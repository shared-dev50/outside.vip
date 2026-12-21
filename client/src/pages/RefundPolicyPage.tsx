import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Mail, Globe } from 'lucide-react';

const PAGE_TITLE = 'Refund Policy | Outside.vip';
const PAGE_DESCRIPTION =
  'Read the Outside.vip Refund Policy covering ticket refund requests, event cancellations, partial refunds, payment processing fees, and late payment refunds.';

interface PolicySectionProps {
  number: string;
  title: string;
  children: React.ReactNode;
}

const PolicySection: React.FC<PolicySectionProps> = ({ number, title, children }) => (
  <section className="space-y-3 pt-8 border-t border-stone-200/80 dark:border-[#2A2F3D] first:border-t-0 first:pt-0">
    <h2 className="font-display font-bold text-lg sm:text-xl text-stone-900 dark:text-[#F3F1EC] tracking-tight">
      {number}. {title}
    </h2>
    <div className="space-y-3 text-sm sm:text-[15px] leading-relaxed text-stone-700 dark:text-[#CBC6BC]">
      {children}
    </div>
  </section>
);

export const RefundPolicyPage: React.FC = () => {
  useEffect(() => {
    if (typeof document === 'undefined') return;

    const previousTitle = document.title;
    document.title = PAGE_TITLE;

    const updatedMetaEntries: Array<{
      element: HTMLMetaElement;
      previousContent: string | null;
      created: boolean;
    }> = [];

    const setMetaTag = (attr: 'name' | 'property', key: string, content: string) => {
      let element = document.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
      const created = !element;
      const previousContent = element ? element.getAttribute('content') : null;

      if (!element) {
        element = document.createElement('meta');
        element.setAttribute(attr, key);
        document.head.appendChild(element);
      }
      element.setAttribute('content', content);
      updatedMetaEntries.push({ element, previousContent, created });
    };

    setMetaTag('name', 'description', PAGE_DESCRIPTION);
    setMetaTag('property', 'og:title', PAGE_TITLE);
    setMetaTag('property', 'og:description', PAGE_DESCRIPTION);
    setMetaTag('property', 'og:type', 'website');
    if (typeof window !== 'undefined' && window.location?.href) {
      setMetaTag('property', 'og:url', window.location.href);
    }
    setMetaTag('name', 'twitter:title', PAGE_TITLE);
    setMetaTag('name', 'twitter:description', PAGE_DESCRIPTION);

    return () => {
      document.title = previousTitle;
      for (const entry of updatedMetaEntries) {
        if (entry.created) {
          entry.element.remove();
        } else if (entry.previousContent !== null) {
          entry.element.setAttribute('content', entry.previousContent);
        }
      }
    };
  }, []);

  return (
    <div className="w-full py-10 sm:py-14 lg:py-16">
      <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 space-y-8 sm:space-y-10">
        <div>
          <Link
            to="/events"
            className="inline-flex items-center gap-1.5 text-xs font-mono uppercase tracking-[0.16em] text-stone-500 hover:text-stone-900 dark:text-[#958F86] dark:hover:text-[#F3F1EC] transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Back to Events</span>
          </Link>
        </div>

        <header className="space-y-4">
          <p className="font-mono text-[11px] uppercase tracking-[0.2em] font-bold text-stone-400 dark:text-[#958F86]">
            Legal &amp; Policies
          </p>
          <h1 className="font-display font-black text-3xl sm:text-4xl tracking-tight text-stone-900 dark:text-[#F3F1EC] leading-tight">
            Outside.vip Refund Policy
          </h1>
          <div className="rounded-2xl border border-stone-200/80 dark:border-[#2A2F3D] bg-white dark:bg-[#14161D] px-5 py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs sm:text-sm text-stone-600 dark:text-[#CBC6BC]">
            <div>
              <span className="font-semibold text-stone-900 dark:text-[#F3F1EC]">Effective date:</span>{' '}
              December 21, 2026
            </div>
            <div>
              <span className="font-semibold text-stone-900 dark:text-[#F3F1EC]">Operated by:</span>{' '}
              Outside.vip
            </div>
          </div>
        </header>

        <article className="rounded-2xl border border-stone-200/80 dark:border-[#2A2F3D] bg-white dark:bg-[#14161D] p-6 sm:p-8 lg:p-10 shadow-xs space-y-8">
          <PolicySection number="1" title="Introduction">
            <p>
              Outside.vip provides an online platform that enables event organizers to list events
              and sell tickets to customers.
            </p>
            <p>
              This Refund Policy explains the general approach to refund requests for tickets
              purchased through Outside.vip. It applies alongside any event specific refund terms
              stated on the relevant event page or communicated by the organizer before checkout.
            </p>
            <p>
              Because event organizers are responsible for their individual events, refund
              eligibility may vary depending on the event and the organizer&apos;s stated terms.
            </p>
          </PolicySection>

          <PolicySection number="2" title="Who Handles Refunds?">
            <p>
              Event organizers are responsible for their events, including decisions concerning
              event cancellations, postponements, changes to event details, and applicable event
              specific refund arrangements.
            </p>
            <p>
              Outside.vip facilitates ticket transactions and processes refunds through its payment
              infrastructure when a refund is approved by the event organizer or platform support,
              or is otherwise required.
            </p>
            <p>
              Submitting a refund request does not automatically mean that a refund will be
              approved.
            </p>
          </PolicySection>

          <PolicySection number="3" title="Event Cancellations and Postponements">
            <p>
              If an event is cancelled, postponed, or materially changed, customers should refer to
              any event specific refund terms stated for the event and any communication issued by
              the organizer. Cancelling an event on Outside.vip does not automatically issue
              refunds.
            </p>
            <p>
              Refund eligibility will be assessed in accordance with the applicable event terms and
              relevant consumer protection laws.
            </p>
            <p>
              Where a refund is approved, Outside.vip will facilitate its processing through the
              original payment method, where supported.
            </p>
          </PolicySection>

          <PolicySection number="4" title="Refund Requests">
            <p>Customers seeking a refund should:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                Review any refund terms stated on the relevant event page or provided by the
                organizer.
              </li>
              <li>
                Contact the event organizer using any contact details or website provided for the
                event.
              </li>
              <li>
                Provide their order number and relevant details when requesting assistance.
              </li>
            </ul>
            <p>
              Customers may also contact Outside.vip at{' '}
              <a
                href="mailto:outsidevip.events@gmail.com"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                outsidevip.events@gmail.com
              </a>{' '}
              if they need assistance with a purchase made through the platform.
            </p>
          </PolicySection>

          <PolicySection number="5" title="Partial Refunds">
            <p>
              Where applicable, refunds may be issued for selected tickets within an order rather
              than the entire order.
            </p>
            <p>
              The amount refunded will depend on the tickets approved for refund and the applicable
              event specific terms. Tickets that have already been checked in for admission are
              generally not eligible for organizer initiated refunds, and free or complimentary
              tickets have no monetary refund amount.
            </p>
          </PolicySection>

          <PolicySection number="6" title="Payment Processing Fees">
            <p>
              Payment processing fees and other applicable transaction costs may not always be
              recoverable when a refund is issued, and are not refunded by default on standard
              ticket refunds.
            </p>
            <p>
              Whether payment processing fees are included in a refund will be assessed on an
              individual basis, taking into account the circumstances of the refund and applicable
              requirements.
            </p>
          </PolicySection>

          <PolicySection number="7" title="Failed or Late Payments">
            <p>
              In some circumstances, a payment may settle after a ticket reservation has expired, an
              order has been cancelled, or the order can no longer be fulfilled (for example, if
              tickets were reallocated or sales closed).
            </p>
            <p>
              Where this happens, Outside.vip&apos;s default approach is to automatically initiate a
              full refund for the affected payment through our payment processor, with automatic
              retries for transient processing errors.
            </p>
            <p>
              If the refund cannot be completed automatically or requires verification, it is
              flagged for manual review and handled by our support team, and we will notify the
              customer by email.
            </p>
          </PolicySection>

          <PolicySection number="8" title="Refund Processing Time">
            <p>
              Once a refund has been approved and successfully initiated, the time it takes for the
              funds to appear in the customer&apos;s account depends on the payment processor, the
              customer&apos;s bank, and the original payment method.
            </p>
            <p>
              Outside.vip cannot guarantee the exact date on which a bank or payment provider will
              make refunded funds available.
            </p>
            <p>
              Customers should retain their refund confirmation and contact their payment provider
              if the refund has been processed but has not appeared within the provider&apos;s
              expected timeframe.
            </p>
          </PolicySection>

          <PolicySection number="9" title="No Guarantee of Automatic Refunds">
            <p>
              Refunds are not automatically issued simply because a customer changes their mind,
              cannot attend an event, or encounters a change in personal circumstances.
            </p>
            <p>
              Refund eligibility is subject to any applicable event specific refund terms, the
              circumstances of the request, and applicable law.
            </p>
            <p>
              Nothing in this policy is intended to limit any refund or other rights that customers
              may have under applicable consumer protection laws.
            </p>
          </PolicySection>

          <PolicySection number="10" title="Policy Updates">
            <p>
              Outside.vip may update this Refund Policy from time to time to reflect changes to its
              services, payment processes, or applicable legal requirements.
            </p>
            <p>The current version will be published on the Outside.vip website.</p>
          </PolicySection>

          <PolicySection number="11" title="Contact">
            <p>
              For questions about this Refund Policy or assistance with a ticket purchase, contact:
            </p>
            <div className="rounded-xl border border-stone-200/80 dark:border-[#2A2F3D] bg-[#FAF9F6] dark:bg-[#0D0E12] p-4 sm:p-5 space-y-2">
              <p className="font-semibold text-stone-900 dark:text-[#F3F1EC]">
                Outside.vip Support
              </p>
              <p className="flex items-center gap-2 text-sm">
                <Mail className="w-4 h-4 text-stone-400 dark:text-[#958F86] shrink-0" aria-hidden="true" />
                <span>
                  Email:{' '}
                  <a
                    href="mailto:outsidevip.events@gmail.com"
                    className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
                  >
                    outsidevip.events@gmail.com
                  </a>
                </span>
              </p>
              <p className="flex items-center gap-2 text-sm">
                <Globe className="w-4 h-4 text-stone-400 dark:text-[#958F86] shrink-0" aria-hidden="true" />
                <span>
                  Website:{' '}
                  <a
                    href="https://out-side.vip"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
                  >
                    https://out-side.vip
                  </a>
                </span>
              </p>
            </div>
          </PolicySection>
        </article>
      </div>
    </div>
  );
};

export default RefundPolicyPage;
