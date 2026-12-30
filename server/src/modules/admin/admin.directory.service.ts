import {
  EventStaffStatus,
  OrderStatus,
  PaymentProvider,
  Prisma,
  TeamMemberStatus,
} from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import {
  buildDateWhere,
  buildPaginationMeta,
  normalizeCurrency,
  queryPaginatedAdminOrders,
} from './admin.helpers.js';
import type {
  AdminEventsQuery,
  AdminOrdersQuery,
  AdminUsersQuery,
} from './admin.schemas.js';

export async function listAdminUsers(query: AdminUsersQuery) {
  const andConditions: Prisma.UserWhereInput[] = [];

  if (query.role) {
    andConditions.push({ role: query.role });
  }
  if (query.status) {
    andConditions.push({ status: query.status });
  }
  if (query.emailVerified !== undefined) {
    andConditions.push({ emailVerified: query.emailVerified });
  }
  if (query.search) {
    andConditions.push({
      OR: [
        { name: { contains: query.search, mode: 'insensitive' } },
        { email: { contains: query.search, mode: 'insensitive' } },
      ],
    });
  }

  const where: Prisma.UserWhereInput = andConditions.length > 0 ? { AND: andConditions } : {};
  const skip = (query.page - 1) * query.limit;

  const [total, users] = await Promise.all([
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
        createdAt: true,
        updatedAt: true,
        organizer: {
          select: {
            id: true,
            displayName: true,
            slug: true,
          },
        },
        _count: {
          select: {
            events: true,
            orders: true,
            eventTeamMemberships: {
              where: { status: TeamMemberStatus.ACTIVE },
            },
            staffAssignments: {
              where: { status: EventStaffStatus.ACTIVE },
            },
          },
        },
      },
    }),
  ]);

  return {
    users: users.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      accountStatus: u.status,
      emailVerified: u.emailVerified,
      emailVerifiedAt: u.emailVerifiedAt ? u.emailVerifiedAt.toISOString() : null,
      createdAt: u.createdAt.toISOString(),
      updatedAt: u.updatedAt.toISOString(),
      hasOrganizerProfile: Boolean(u.organizer),
      organizerProfile: u.organizer
        ? {
            id: u.organizer.id,
            displayName: u.organizer.displayName,
            slug: u.organizer.slug,
          }
        : null,
      stripeConnected: Boolean(u.stripeAccountId),
      counts: {
        eventsOwned: u._count.events,
        ordersPlaced: u._count.orders,
        activeEventTeamMemberships: u._count.eventTeamMemberships,
        activeEventStaffAssignments: u._count.staffAssignments,
      },
    })),
    pagination: buildPaginationMeta(query.page, query.limit, total),
  };
}

export async function listAdminEvents(query: AdminEventsQuery) {
  const dateFilter = buildDateWhere(query);
  const andConditions: Prisma.EventWhereInput[] = [];

  if (query.status) {
    andConditions.push({ status: query.status });
  }
  if (query.organizerId) {
    andConditions.push({ organizerId: query.organizerId });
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
      ],
    });
  }

  const where: Prisma.EventWhereInput = andConditions.length > 0 ? { AND: andConditions } : {};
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
        organizer: {
          select: {
            id: true,
            name: true,
            organizer: {
              select: {
                displayName: true,
                slug: true,
              },
            },
          },
        },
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
        organizer: {
          id: ev.organizer.id,
          name: ev.organizer.name,
          displayName: ev.organizer.organizer?.displayName ?? ev.organizer.name,
          slug: ev.organizer.organizer?.slug ?? null,
        },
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

export async function listAdminOrders(query: AdminOrdersQuery) {
  // Default to Paid orders when no explicit status, paymentStatus, or refundStatus filter is provided.
  // Passing status=ALL explicitly requests all order statuses.
  const effectiveStatus =
    query.status && query.status.length > 0
      ? query.status
      : !query.paymentStatus && !query.refundStatus
        ? (['PAID'] as const)
        : undefined;

  const result = await queryPaginatedAdminOrders({
    organizerId: query.organizerId,
    eventId: query.eventId,
    search: query.search,
    status: effectiveStatus ? [...effectiveStatus] : undefined,
    paymentStatus: query.paymentStatus,
    refundStatus: query.refundStatus,
    startDate: query.startDate,
    endDate: query.endDate,
    page: query.page,
    limit: query.limit,
  });

  return {
    filter: {
      status: effectiveStatus && effectiveStatus.length === 1 ? effectiveStatus[0] : null,
      startDate: query.startDate ? query.startDate.toISOString() : null,
      endDate: query.endDate ? query.endDate.toISOString() : null,
    },
    ...result,
  };
}
