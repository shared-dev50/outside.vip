import {
  EventStatus,
  OrderStatus,
  PaymentProvider,
  Prisma,
  Role,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { NotFoundError } from '../../utils/errors.js';
import {
  buildDateWhere,
  buildPaginationMeta,
  computeCurrencyFinanceBreakdown,
  normalizeCurrency,
  queryPaginatedAdminOrders,
} from './admin.helpers.js';
import type {
  AdminOrganizerDetailQuery,
  AdminOrganizerEventsQuery,
  AdminOrganizerOrdersQuery,
  AdminOrganizersQuery,
} from './admin.schemas.js';

function isOrganizerUserFilter(): Prisma.UserWhereInput {
  return {
    OR: [
      { role: Role.ORGANIZER },
      { organizer: { isNot: null } },
      { events: { some: {} } },
    ],
  };
}

function assertOrganizerAccountRecord<T extends { role: Role; organizer: unknown | null; _count: { events: number } } | null>(
  user: T
): asserts user is NonNullable<T> {
  if (!user) {
    throw new NotFoundError('Organizer not found');
  }
  const qualifiesAsOrganizer =
    user.role === Role.ORGANIZER || user.organizer !== null || user._count.events > 0;
  if (!qualifiesAsOrganizer) {
    throw new NotFoundError('Organizer not found');
  }
}

export async function listAdminOrganizers(query: AdminOrganizersQuery) {
  const andConditions: Prisma.UserWhereInput[] = [isOrganizerUserFilter()];

  if (query.status) {
    andConditions.push({ status: query.status });
  }

  if (query.emailVerified !== undefined) {
    andConditions.push({ emailVerified: query.emailVerified });
  }

  if (query.verificationStatus) {
    switch (query.verificationStatus) {
      case 'EMAIL_VERIFIED':
        andConditions.push({ emailVerified: true });
        break;
      case 'EMAIL_UNVERIFIED':
        andConditions.push({ emailVerified: false });
        break;
      case 'STRIPE_CONNECTED':
        andConditions.push({ stripeAccountId: { not: null } });
        break;
      case 'STRIPE_NOT_CONNECTED':
        andConditions.push({ stripeAccountId: null });
        break;
      case 'STRIPE_VERIFIED':
        andConditions.push({
          stripeAccountId: { not: null },
          stripeAccountDetailsSubmitted: true,
          stripeAccountChargesEnabled: true,
          stripeAccountPayoutsEnabled: true,
        });
        break;
      case 'STRIPE_INCOMPLETE':
        andConditions.push({
          stripeAccountId: { not: null },
          OR: [
            { stripeAccountDetailsSubmitted: false },
            { stripeAccountChargesEnabled: false },
            { stripeAccountPayoutsEnabled: false },
          ],
        });
        break;
    }
  }

  if (query.search) {
    andConditions.push({
      OR: [
        { id: { contains: query.search, mode: 'insensitive' } },
        { name: { contains: query.search, mode: 'insensitive' } },
        { email: { contains: query.search, mode: 'insensitive' } },
        { organizer: { displayName: { contains: query.search, mode: 'insensitive' } } },
        { organizer: { slug: { contains: query.search, mode: 'insensitive' } } },
      ],
    });
  }

  const where: Prisma.UserWhereInput = { AND: andConditions };
  const skip = (query.page - 1) * query.limit;

  const [total, organizers] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      skip,
      take: query.limit,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        status: true,
        emailVerified: true,
        emailVerifiedAt: true,
        stripeAccountId: true,
        stripeAccountCountry: true,
        stripeAccountDefaultCurrency: true,
        stripeAccountDetailsSubmitted: true,
        stripeAccountChargesEnabled: true,
        stripeAccountPayoutsEnabled: true,
        stripeAccountDisabledReason: true,
        stripeAccountSyncedAt: true,
        createdAt: true,
        organizer: {
          select: {
            id: true,
            displayName: true,
            slug: true,
            logoUrl: true,
            websiteUrl: true,
            createdAt: true,
          },
        },
        _count: {
          select: {
            events: true,
          },
        },
      },
    }),
  ]);

  const organizerIds = organizers.map((o) => o.id);
  const eventCountMap = new Map<string, { total: number; published: number; draft: number }>();
  const salesByOrganizerMap = new Map<
    string,
    Map<
      string,
      {
        currency: string;
        paidOrderCount: number;
        grossBuyerVolumeInCents: number;
        organizerNetTicketSalesInCents: number;
      }
    >
  >();
  const freeOrderCountMap = new Map<string, number>();

  if (organizerIds.length > 0) {
    const [eventGroups, paidOrderRows, freeOrderRows] = await Promise.all([
      prisma.event.groupBy({
        by: ['organizerId', 'status'],
        where: { organizerId: { in: organizerIds } },
        _count: { _all: true },
      }),
      prisma.order.findMany({
        where: {
          event: { organizerId: { in: organizerIds } },
          status: { in: [OrderStatus.COMPLETED, OrderStatus.REFUNDED] },
          paymentProvider: { not: PaymentProvider.FREE },
          totalInCents: { gt: 0 },
        },
        select: {
          currency: true,
          totalInCents: true,
          organizerNetInCents: true,
          event: {
            select: { organizerId: true },
          },
        },
      }),
      prisma.order.findMany({
        where: {
          event: { organizerId: { in: organizerIds } },
          status: OrderStatus.COMPLETED,
          OR: [{ paymentProvider: PaymentProvider.FREE }, { totalInCents: 0 }],
        },
        select: {
          event: {
            select: { organizerId: true },
          },
        },
      }),
    ]);

    for (const row of eventGroups) {
      const entry = eventCountMap.get(row.organizerId) ?? { total: 0, published: 0, draft: 0 };
      const count = row._count._all;
      entry.total += count;
      if (row.status === EventStatus.PUBLISHED) entry.published += count;
      else if (row.status === EventStatus.DRAFT) entry.draft += count;
      eventCountMap.set(row.organizerId, entry);
    }

    for (const order of paidOrderRows) {
      const orgId = order.event.organizerId;
      const currency = normalizeCurrency(order.currency);
      let orgMap = salesByOrganizerMap.get(orgId);
      if (!orgMap) {
        orgMap = new Map();
        salesByOrganizerMap.set(orgId, orgMap);
      }
      const existing = orgMap.get(currency) ?? {
        currency,
        paidOrderCount: 0,
        grossBuyerVolumeInCents: 0,
        organizerNetTicketSalesInCents: 0,
      };
      existing.paidOrderCount += 1;
      existing.grossBuyerVolumeInCents += order.totalInCents;
      existing.organizerNetTicketSalesInCents += order.organizerNetInCents;
      orgMap.set(currency, existing);
    }

    for (const freeOrder of freeOrderRows) {
      const orgId = freeOrder.event.organizerId;
      freeOrderCountMap.set(orgId, (freeOrderCountMap.get(orgId) ?? 0) + 1);
    }
  }

  const items = organizers.map((org) => {
    const eventCounts = eventCountMap.get(org.id) ?? {
      total: org._count.events,
      published: 0,
      draft: 0,
    };
    const salesByCurrency = Array.from(salesByOrganizerMap.get(org.id)?.values() ?? []).sort(
      (a, b) => a.currency.localeCompare(b.currency)
    );
    const paidOrdersCount = salesByCurrency.reduce((acc, s) => acc + s.paidOrderCount, 0);

    return {
      id: org.id,
      name: org.name,
      email: org.email,
      displayName: org.organizer?.displayName ?? org.name,
      role: org.role,
      accountStatus: org.status,
      emailVerified: org.emailVerified,
      emailVerifiedAt: org.emailVerifiedAt ? org.emailVerifiedAt.toISOString() : null,
      createdAt: org.createdAt.toISOString(),
      profile: org.organizer
        ? {
            id: org.organizer.id,
            displayName: org.organizer.displayName,
            slug: org.organizer.slug,
            logoUrl: org.organizer.logoUrl,
            websiteUrl: org.organizer.websiteUrl,
            createdAt: org.organizer.createdAt.toISOString(),
          }
        : null,
      stripeConnect: {
        isConnected: Boolean(org.stripeAccountId),
        detailsSubmitted: org.stripeAccountDetailsSubmitted,
        chargesEnabled: org.stripeAccountChargesEnabled,
        payoutsEnabled: org.stripeAccountPayoutsEnabled,
        country: org.stripeAccountCountry,
        defaultCurrency: org.stripeAccountDefaultCurrency,
        disabledReason: org.stripeAccountDisabledReason,
        syncedAt: org.stripeAccountSyncedAt ? org.stripeAccountSyncedAt.toISOString() : null,
      },
      counts: {
        totalEvents: eventCounts.total,
        publishedEvents: eventCounts.published,
        draftEvents: eventCounts.draft,
        paidOrders: paidOrdersCount,
        freeOrders: freeOrderCountMap.get(org.id) ?? 0,
      },
      salesByCurrency,
    };
  });

  return {
    organizers: items,
    pagination: buildPaginationMeta(query.page, query.limit, total),
  };
}

export async function getAdminOrganizerDetail(
  organizerId: string,
  query: AdminOrganizerDetailQuery
) {
  const user = await prisma.user.findUnique({
    where: { id: organizerId },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      status: true,
      emailVerified: true,
      emailVerifiedAt: true,
      stripeAccountId: true,
      stripeAccountCountry: true,
      stripeAccountDefaultCurrency: true,
      stripeAccountDetailsSubmitted: true,
      stripeAccountChargesEnabled: true,
      stripeAccountPayoutsEnabled: true,
      stripeAccountDisabledReason: true,
      stripeAccountSyncedAt: true,
      createdAt: true,
      updatedAt: true,
      organizer: {
        select: {
          id: true,
          displayName: true,
          slug: true,
          bio: true,
          websiteUrl: true,
          instagramHandle: true,
          twitterHandle: true,
          logoUrl: true,
          createdAt: true,
          updatedAt: true,
        },
      },
      payoutDetails: {
        select: {
          id: true,
          country: true,
          accountCurrency: true,
        },
      },
      _count: {
        select: {
          events: true,
        },
      },
    },
  });

  assertOrganizerAccountRecord(user);

  const now = new Date();
  const [
    eventStatusGroups,
    upcomingPublishedCount,
    pastPublishedCount,
    recentEvents,
    orderStatusGroups,
    paidCompletedOrderCount,
    paidRefundedOrderCount,
    freeCompletedOrderCount,
    financialsByCurrency,
  ] = await Promise.all([
    prisma.event.groupBy({
      by: ['status'],
      where: { organizerId },
      _count: { _all: true },
    }),
    prisma.event.count({
      where: {
        organizerId,
        status: EventStatus.PUBLISHED,
        endAt: { gte: now },
      },
    }),
    prisma.event.count({
      where: {
        organizerId,
        status: EventStatus.PUBLISHED,
        endAt: { lt: now },
      },
    }),
    prisma.event.findMany({
      where: { organizerId },
      orderBy: [{ startAt: 'desc' }, { createdAt: 'desc' }],
      take: 10,
      select: {
        id: true,
        slug: true,
        title: true,
        status: true,
        startAt: true,
        endAt: true,
        city: true,
        country: true,
        ticketTiers: {
          select: {
            currency: true,
            totalCapacity: true,
            soldQuantity: true,
            reservedQuantity: true,
          },
        },
      },
    }),
    prisma.order.groupBy({
      by: ['status'],
      where: { event: { organizerId } },
      _count: { _all: true },
    }),
    prisma.order.count({
      where: {
        event: { organizerId },
        status: OrderStatus.COMPLETED,
        paymentProvider: { not: PaymentProvider.FREE },
        totalInCents: { gt: 0 },
      },
    }),
    prisma.order.count({
      where: {
        event: { organizerId },
        status: OrderStatus.REFUNDED,
        paymentProvider: { not: PaymentProvider.FREE },
        totalInCents: { gt: 0 },
      },
    }),
    prisma.order.count({
      where: {
        event: { organizerId },
        status: OrderStatus.COMPLETED,
        OR: [{ paymentProvider: PaymentProvider.FREE }, { totalInCents: 0 }],
      },
    }),
    computeCurrencyFinanceBreakdown({
      organizerId,
      startDate: query.startDate,
      endDate: query.endDate,
    }),
  ]);

  const eventsByStatus = {
    draft: 0,
    preLaunch: 0,
    published: 0,
    archived: 0,
    cancelled: 0,
  };
  let totalEvents = 0;
  for (const row of eventStatusGroups) {
    const count = row._count._all;
    totalEvents += count;
    if (row.status === EventStatus.DRAFT) eventsByStatus.draft += count;
    else if (row.status === EventStatus.PRE_LAUNCH) eventsByStatus.preLaunch += count;
    else if (row.status === EventStatus.PUBLISHED) eventsByStatus.published += count;
    else if (row.status === EventStatus.ARCHIVED) eventsByStatus.archived += count;
    else if (row.status === EventStatus.CANCELLED) eventsByStatus.cancelled += count;
  }

  const ordersByStatus = {
    pending: 0,
    completed: 0,
    cancelled: 0,
    expired: 0,
    refunded: 0,
  };
  let totalOrders = 0;
  for (const row of orderStatusGroups) {
    const count = row._count._all;
    totalOrders += count;
    if (row.status === OrderStatus.PENDING) ordersByStatus.pending += count;
    else if (row.status === OrderStatus.COMPLETED) ordersByStatus.completed += count;
    else if (row.status === OrderStatus.CANCELLED) ordersByStatus.cancelled += count;
    else if (row.status === OrderStatus.EXPIRED) ordersByStatus.expired += count;
    else if (row.status === OrderStatus.REFUNDED) ordersByStatus.refunded += count;
  }

  return {
    generatedAt: now.toISOString(),
    filter: {
      isFiltered: Boolean(query.startDate && query.endDate),
      startDate: query.startDate ? query.startDate.toISOString() : null,
      endDate: query.endDate ? query.endDate.toISOString() : null,
    },
    account: {
      id: user.id,
      name: user.name,
      email: user.email,
      displayName: user.organizer?.displayName ?? user.name,
      role: user.role,
      accountStatus: user.status,
      emailVerified: user.emailVerified,
      emailVerifiedAt: user.emailVerifiedAt ? user.emailVerifiedAt.toISOString() : null,
      createdAt: user.createdAt.toISOString(),
      updatedAt: user.updatedAt.toISOString(),
      profile: user.organizer
        ? {
            id: user.organizer.id,
            displayName: user.organizer.displayName,
            slug: user.organizer.slug,
            bio: user.organizer.bio,
            websiteUrl: user.organizer.websiteUrl,
            instagramHandle: user.organizer.instagramHandle,
            twitterHandle: user.organizer.twitterHandle,
            logoUrl: user.organizer.logoUrl,
            createdAt: user.organizer.createdAt.toISOString(),
            updatedAt: user.organizer.updatedAt.toISOString(),
          }
        : null,
      verification: {
        emailVerified: user.emailVerified,
        stripeConnected: Boolean(user.stripeAccountId),
        stripeDetailsSubmitted: user.stripeAccountDetailsSubmitted,
        stripeChargesEnabled: user.stripeAccountChargesEnabled,
        stripePayoutsEnabled: user.stripeAccountPayoutsEnabled,
        stripeCountry: user.stripeAccountCountry,
        stripeDefaultCurrency: user.stripeAccountDefaultCurrency,
        stripeDisabledReason: user.stripeAccountDisabledReason,
        stripeSyncedAt: user.stripeAccountSyncedAt
          ? user.stripeAccountSyncedAt.toISOString()
          : null,
        hasPayoutDetails: Boolean(user.payoutDetails),
        payoutDetailsCountry: user.payoutDetails?.country ?? null,
        payoutDetailsCurrency: user.payoutDetails?.accountCurrency ?? null,
      },
    },
    events: {
      total: totalEvents,
      byStatus: eventsByStatus,
      upcomingPublished: upcomingPublishedCount,
      pastPublished: pastPublishedCount,
      recentEvents: recentEvents.map((ev) => {
        const currencies = Array.from(
          new Set(ev.ticketTiers.map((t) => normalizeCurrency(t.currency)))
        ).sort();
        return {
          id: ev.id,
          slug: ev.slug,
          title: ev.title,
          status: ev.status,
          startAt: ev.startAt.toISOString(),
          endAt: ev.endAt.toISOString(),
          city: ev.city,
          country: ev.country,
          currencies,
          totalCapacity: ev.ticketTiers.reduce((s, t) => s + t.totalCapacity, 0),
          soldQuantity: ev.ticketTiers.reduce((s, t) => s + t.soldQuantity, 0),
          reservedQuantity: ev.ticketTiers.reduce((s, t) => s + t.reservedQuantity, 0),
        };
      }),
    },
    financialsByCurrency,
    orders: {
      total: totalOrders,
      paidCompleted: paidCompletedOrderCount,
      paidRefunded: paidRefundedOrderCount,
      freeCompleted: freeCompletedOrderCount,
      byStatus: ordersByStatus,
    },
  };
}

async function ensureOrganizerExists(organizerId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: organizerId },
    select: {
      id: true,
      role: true,
      organizer: { select: { id: true } },
      _count: { select: { events: true } },
    },
  });
  assertOrganizerAccountRecord(user);
}

export async function listAdminOrganizerEvents(
  organizerId: string,
  query: AdminOrganizerEventsQuery
) {
  await ensureOrganizerExists(organizerId);

  const dateFilter = buildDateWhere(query);
  const andConditions: Prisma.EventWhereInput[] = [{ organizerId }];

  if (query.status) {
    andConditions.push({ status: query.status });
  }
  if (dateFilter) {
    andConditions.push(
      query.dateBasis === 'createdAt'
        ? { createdAt: dateFilter }
        : { startAt: dateFilter }
    );
  }
  if (query.search) {
    andConditions.push({
      OR: [
        { title: { contains: query.search, mode: 'insensitive' } },
        { slug: { contains: query.search, mode: 'insensitive' } },
        { city: { contains: query.search, mode: 'insensitive' } },
        { venueName: { contains: query.search, mode: 'insensitive' } },
      ],
    });
  }

  const where: Prisma.EventWhereInput = { AND: andConditions };
  const skip = (query.page - 1) * query.limit;

  const [total, events] = await Promise.all([
    prisma.event.count({ where }),
    prisma.event.findMany({
      where,
      skip,
      take: query.limit,
      orderBy: [{ startAt: 'desc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        slug: true,
        title: true,
        status: true,
        category: true,
        venueName: true,
        city: true,
        country: true,
        startAt: true,
        endAt: true,
        createdAt: true,
        updatedAt: true,
        isManuallySoldOut: true,
        isPasswordProtected: true,
        ticketTiers: {
          select: {
            currency: true,
            totalCapacity: true,
            soldQuantity: true,
            reservedQuantity: true,
          },
        },
      },
    }),
  ]);

  const eventIds = events.map((e) => e.id);
  const salesMap = new Map<
    string,
    Map<
      string,
      {
        currency: string;
        paidOrderCount: number;
        refundedOrderCount: number;
        grossBuyerVolumeInCents: number;
        organizerNetTicketSalesInCents: number;
      }
    >
  >();
  const freeOrderMap = new Map<string, number>();

  if (eventIds.length > 0) {
    const [paidGroups, freeGroups] = await Promise.all([
      prisma.order.groupBy({
        by: ['eventId', 'currency', 'status'],
        where: {
          eventId: { in: eventIds },
          status: { in: [OrderStatus.COMPLETED, OrderStatus.REFUNDED] },
          paymentProvider: { not: PaymentProvider.FREE },
          totalInCents: { gt: 0 },
        },
        _count: { _all: true },
        _sum: {
          totalInCents: true,
          organizerNetInCents: true,
        },
      }),
      prisma.order.groupBy({
        by: ['eventId'],
        where: {
          eventId: { in: eventIds },
          status: OrderStatus.COMPLETED,
          OR: [{ paymentProvider: PaymentProvider.FREE }, { totalInCents: 0 }],
        },
        _count: { _all: true },
      }),
    ]);

    for (const row of paidGroups) {
      const currency = normalizeCurrency(row.currency);
      let evMap = salesMap.get(row.eventId);
      if (!evMap) {
        evMap = new Map();
        salesMap.set(row.eventId, evMap);
      }
      const existing = evMap.get(currency) ?? {
        currency,
        paidOrderCount: 0,
        refundedOrderCount: 0,
        grossBuyerVolumeInCents: 0,
        organizerNetTicketSalesInCents: 0,
      };
      const count = row._count._all;
      existing.paidOrderCount += count;
      if (row.status === OrderStatus.REFUNDED) {
        existing.refundedOrderCount += count;
      }
      existing.grossBuyerVolumeInCents += row._sum.totalInCents ?? 0;
      existing.organizerNetTicketSalesInCents += row._sum.organizerNetInCents ?? 0;
      evMap.set(currency, existing);
    }

    for (const row of freeGroups) {
      freeOrderMap.set(row.eventId, row._count._all);
    }
  }

  return {
    organizerId,
    filter: {
      dateBasis: query.dateBasis,
      startDate: query.startDate ? query.startDate.toISOString() : null,
      endDate: query.endDate ? query.endDate.toISOString() : null,
    },
    events: events.map((ev) => {
      const currencies = Array.from(
        new Set(ev.ticketTiers.map((t) => normalizeCurrency(t.currency)))
      ).sort();
      const salesByCurrency = Array.from(salesMap.get(ev.id)?.values() ?? []).sort((a, b) =>
        a.currency.localeCompare(b.currency)
      );
      const paidOrdersCount = salesByCurrency.reduce((acc, s) => acc + s.paidOrderCount, 0);

      return {
        id: ev.id,
        slug: ev.slug,
        title: ev.title,
        status: ev.status,
        category: ev.category,
        venueName: ev.venueName,
        city: ev.city,
        country: ev.country,
        startAt: ev.startAt.toISOString(),
        endAt: ev.endAt.toISOString(),
        createdAt: ev.createdAt.toISOString(),
        updatedAt: ev.updatedAt.toISOString(),
        isManuallySoldOut: ev.isManuallySoldOut,
        isPasswordProtected: ev.isPasswordProtected,
        currencies,
        primaryCurrency: currencies[0] ?? 'USD',
        ticketSummary: {
          tiersCount: ev.ticketTiers.length,
          totalCapacity: ev.ticketTiers.reduce((s, t) => s + t.totalCapacity, 0),
          soldQuantity: ev.ticketTiers.reduce((s, t) => s + t.soldQuantity, 0),
          reservedQuantity: ev.ticketTiers.reduce((s, t) => s + t.reservedQuantity, 0),
        },
        orderSummary: {
          paidOrders: paidOrdersCount,
          freeOrders: freeOrderMap.get(ev.id) ?? 0,
        },
        salesByCurrency,
      };
    }),
    pagination: buildPaginationMeta(query.page, query.limit, total),
  };
}

export async function listAdminOrganizerOrders(
  organizerId: string,
  query: AdminOrganizerOrdersQuery
) {
  await ensureOrganizerExists(organizerId);

  const result = await queryPaginatedAdminOrders({
    organizerId,
    search: query.search,
    status: query.status,
    paymentStatus: query.paymentStatus,
    refundStatus: query.refundStatus,
    startDate: query.startDate,
    endDate: query.endDate,
    page: query.page,
    limit: query.limit,
  });

  return {
    organizerId,
    filter: {
      startDate: query.startDate ? query.startDate.toISOString() : null,
      endDate: query.endDate ? query.endDate.toISOString() : null,
    },
    ...result,
  };
}
