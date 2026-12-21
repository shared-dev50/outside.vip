import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Mail, Globe } from 'lucide-react';

const PAGE_TITLE = 'Terms of Service | Outside.vip';
const PAGE_DESCRIPTION =
  'Read the Outside.vip Terms of Service governing accounts, event listings, ticket purchases, Stripe payments, organizer payouts, refunds, and platform use.';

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

export const TermsOfServicePage: React.FC = () => {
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
            Outside.vip Terms of Service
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
          <PolicySection number="1" title="Acceptance of Terms">
            <p>
              These Terms of Service govern your access to and use of Outside.vip, available at{' '}
              <a
                href="https://out-side.vip"
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                https://out-side.vip
              </a>
              , including all ticketing, event management, check in, and related services provided
              through the platform.
            </p>
            <p>
              By accessing the website, creating an account, publishing an event, or purchasing a
              ticket, you agree to be bound by these Terms together with our{' '}
              <Link
                to="/terms/privacy-policy"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                Privacy Policy
              </Link>{' '}
              and{' '}
              <Link
                to="/terms/refund-policy"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                Refund Policy
              </Link>
              . If you do not agree, do not use Outside.vip.
            </p>
          </PolicySection>

          <PolicySection number="2" title="About Outside.vip">
            <p>
              Outside.vip is an online event discovery and ticketing platform that enables
              independent event organizers to list events, manage ticket inventory, check in guests,
              and sell tickets to attendees.
            </p>
            <p>
              Outside.vip is a technology platform and is not the creator, host, or organizer of the
              events listed on the site. Purchasing a ticket through Outside.vip creates a direct
              relationship between the attendee and the event organizer regarding attendance and
              event delivery. Outside.vip does not guarantee the quality, safety, legality,
              availability, or successful delivery of any listed event, nor does it independently
              verify every organizer or listing.
            </p>
          </PolicySection>

          <PolicySection number="3" title="Eligibility, Accounts and Security">
            <p>
              You must be legally capable of entering into a binding agreement under applicable law
              to register an account, organize an event, or complete a paid purchase on Outside.vip.
              If you act on behalf of a business or organization, you represent that you have
              authority to bind that organization to these Terms.
            </p>
            <p>
              Creating an account requires your name, a valid email address, and a password,
              followed by email verification. Authenticated users may sign in with a password or a
              one time email verification code, and verified users may create draft events and
              receive organizer access when creating their first event. Organizers may also invite
              event administrators, hosts, and door check in staff with event specific permissions.
            </p>
            <p>
              You are responsible for keeping your login credentials, email inbox, active sessions,
              and order access links secure, and for all activity conducted through your account.
              You may revoke active sessions or change your password from your account settings and
              should notify Outside.vip promptly if you suspect unauthorized access.
            </p>
          </PolicySection>

          <PolicySection number="4" title="Attendee Responsibilities">
            <p>As a ticket purchaser or attendee, you agree to:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                Provide accurate contact details during checkout or waitlist registration, including
                your full name, email address, and phone number.
              </li>
              <li>
                Review event details carefully before purchasing, including dates, venue location,
                ticket tier descriptions, pricing, and any age restrictions or entry rules posted by
                the organizer.
              </li>
              <li>
                Keep your digital tickets, QR codes, and order links confidential and comply with
                the organizer&apos;s venue rules and admission requirements.
              </li>
            </ul>
            <p>
              Opting in to receive organizer news or future event updates at checkout is optional
              and disabled by default.
            </p>
          </PolicySection>

          <PolicySection number="5" title="Organizer Responsibilities and Event Listings">
            <p>If you create, manage, or publish an event on Outside.vip, you are solely responsible for:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                Providing accurate and complete event descriptions, schedules, venue details, ticket
                tiers, pricing, capacity limits, age restrictions, and admission terms.
              </li>
              <li>
                Holding all necessary rights, licences, venue bookings, permits, and permissions to
                publish event content and host the event.
              </li>
              <li>
                Delivering the event as advertised and managing guest admission, safety, and
                attendee communications.
              </li>
              <li>
                Handling event cancellations, date or venue changes, postponements, and all
                applicable refund obligations to ticket holders.
              </li>
              <li>
                Complying with all applicable laws, tax obligations, consumer protection rules, and
                privacy requirements governing your event and any attendee data you access.
              </li>
              <li>
                Maintaining accurate organizer profile details, Stripe Connect onboarding
                information, and payout eligibility, as well as supervising any event
                administrators, hosts, or door staff you invite to your event team.
              </li>
            </ul>
          </PolicySection>

          <PolicySection number="6" title="Ticket Purchases, Pricing and Fees">
            <p>
              Organizers set ticket prices and capacities for their events, including free tiers and
              paid tiers. When you initiate checkout, Outside.vip places a temporary 15 minute
              reservation hold on your selected tickets so you can complete payment. If payment is
              not completed before the reservation expires, the tickets may be released to other
              buyers.
            </p>
            <p>
              Free ticket orders incur no platform or payment processing fees. For paid ticket
              orders, the total price displayed prior to payment includes the organizer&apos;s
              ticket price together with applicable checkout fees, consisting of Outside.vip&apos;s
              platform fee, a per ticket service fee, and estimated payment processing charges. All
              applicable totals are shown clearly before you authorize payment.
            </p>
            <p>
              For sold out tiers where an organizer enables a waitlist, joining the waitlist does
              not guarantee ticket availability. If tickets become available, waitlist offers are
              sent sequentially and expire automatically if not claimed within the stated window.
            </p>
          </PolicySection>

          <PolicySection number="7" title="Payments and Stripe Processing">
            <p>
              Paid ticket transactions on Outside.vip are processed by Stripe, including credit and
              debit cards as well as Apple Pay and Google Pay where supported by your device and
              browser. Payment card numbers, security codes, and wallet credentials are entered
              directly into Stripe hosted fields and submitted directly to Stripe; Outside.vip does
              not collect or store full card numbers or CVC codes.
            </p>
            <p>
              Outside.vip retains transaction identifiers, payment amounts, currencies, fee records,
              and payment statuses received from Stripe to fulfill orders, issue passes, process
              refunds, and maintain financial records. Orders are finalized only after Stripe
              confirms payment settlement. Your use of Stripe payment services is also subject to
              Stripe&apos;s applicable terms and policies.
            </p>
          </PolicySection>

          <PolicySection number="8" title="Organizer Onboarding, Transfers and Payouts">
            <p>
              To publish paid events and receive proceeds from ticket sales, organizers must
              complete onboarding through Stripe Connect Express and maintain an eligible connected
              account with active transfer capabilities, verified payout details, and supported USD
              settlement. Draft event creation does not require completed Stripe onboarding, but
              publishing paid events and withdrawing funds do.
            </p>
            <p>
              Customer ticket payments are collected through Outside.vip&apos;s platform Stripe
              account. Organizer net ticket earnings remain pending until Stripe settlement clears,
              after which eligible funds become available in the organizer&apos;s Outside.vip
              finance balance. Organizers request withdrawals manually from their available balance
              to transfer funds to their connected Stripe Express account, from which bank payouts
              are processed by Stripe.
            </p>
            <p>
              Transfers and bank payouts are not guaranteed or instantaneous. Timing and eligibility
              depend on Stripe settlement schedules, verification requirements, bank processing
              times, active disputes, refunds, event cancellations, platform balance availability,
              and compliance checks. Outside.vip may hold, delay, or offset balances where necessary
              to cover refunds, chargebacks, payment reversals, suspected fraud, or regulatory
              requirements.
            </p>
          </PolicySection>

          <PolicySection number="9" title="Event Cancellations, Postponements and Refunds">
            <p>
              Event organizers are responsible for deciding and communicating event cancellations,
              postponements, and material schedule or venue changes. Outside.vip does not provide an
              automated postponement workflow; organizers manage schedule changes by updating event
              details and communicating with ticket holders, or by cancelling the event on the
              platform.
            </p>
            <p>
              Refunds are governed by our{' '}
              <Link
                to="/terms/refund-policy"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                Refund Policy
              </Link>
              , which forms part of these Terms. In summary:
            </p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                Ordinary ticket refunds are not self service for buyers and are handled manually by
                the authorized event organizer or platform administrators.
              </li>
              <li>
                Cancelling an event on Outside.vip disables passes for admission but does not
                automatically trigger refunds from the platform.
              </li>
              <li>
                Partial refunds may be issued for selected tickets within an order rather than the
                entire order.
              </li>
              <li>
                Tickets that have already been checked in for admission cannot be refunded by
                organizers and are restricted to exceptional platform administrator review.
              </li>
              <li>
                Where a late or asynchronous payment settles after an order has expired, been
                cancelled, or can no longer be fulfilled, Outside.vip automatically initiates a full
                refund through Stripe, with manual support review if automatic processing fails.
              </li>
              <li>
                Complimentary and free tickets carry no monetary refund value.
              </li>
            </ul>
            <p>
              Please review the{' '}
              <Link
                to="/terms/refund-policy"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                Refund Policy
              </Link>{' '}
              for full details on refund requests, processing fees, and timelines.
            </p>
          </PolicySection>

          <PolicySection number="10" title="Tickets, QR Codes and Event Admission">
            <p>
              Upon order confirmation, Outside.vip issues digital admission passes containing unique
              cryptographic QR codes, accessible via your order confirmation link and downloadable
              as PDF passes. Each ticket is validated at event entry using Outside.vip&apos;s
              scanner tools by the event organizer, authorized event administrators, or invited door
              staff.
            </p>
            <p>
              Once a ticket is scanned and marked as checked in, cancelled, or refunded, it cannot
              be reused for admission. You are responsible for safeguarding your QR pass;
              Outside.vip is not responsible for denied entry caused by duplicated, shared, lost,
              or compromised ticket codes.
            </p>
            <p>
              Outside.vip does not provide an automated ticket transfer system or a ticket resale
              marketplace. Final admission decisions, including age verification and venue capacity
              or safety rules, rest with the event organizer and venue staff.
            </p>
          </PolicySection>

          <PolicySection number="11" title="Complimentary Tickets">
            <p>
              Event organizers and authorized event personnel may issue complimentary zero price
              tickets directly to recipients within available tier capacity. Complimentary tickets
              provide standard digital QR admission passes subject to the same entry and validation
              rules as purchased tickets, carry no cash or monetary refund value, and may be
              cancelled locally by the organizer or platform administrators.
            </p>
          </PolicySection>

          <PolicySection number="12" title="Promotional Links and Traffic Reporting">
            <p>
              Organizers and invited event hosts may create promotional short links to share events
              across external channels. Promotional link analytics on Outside.vip provide traffic
              reporting only, including total clicks, unique visitors, daily visit counts, and top
              referring sources.
            </p>
            <p>
              Traffic metrics do not represent sales attribution, ticket revenue tracking, or
              commission calculations, and Outside.vip does not guarantee the accuracy of external
              referrer data or administer promoter compensation arrangements between organizers and
              hosts.
            </p>
          </PolicySection>

          <PolicySection number="13" title="Prohibited Activities and Fraud">
            <p>You agree not to use Outside.vip to:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                List, promote, or sell tickets to unlawful, deceptive, fraudulent, or nonexistent
                events.
              </li>
              <li>
                Create counterfeit tickets, duplicate QR passes, manipulate inventory holds, or
                submit fraudulent payments or abusive chargebacks.
              </li>
              <li>
                Bypass authentication, role permissions, CSRF protections, rate limits, password
                protected event gates, or upload security checks.
              </li>
              <li>
                Scrape, harvest, or misuse attendee or organizer personal data, send unsolicited
                spam, or submit automated abuse through the Contact form or waitlist.
              </li>
              <li>
                Upload malicious files or content that infringes copyright, trademark, privacy, or
                other third party rights.
              </li>
              <li>
                Impersonate another person, organizer, or Outside.vip representative, or interfere
                with platform infrastructure.
              </li>
            </ul>
          </PolicySection>

          <PolicySection number="14" title="Intellectual Property and Content Licences">
            <p>
              The Outside.vip platform, including its software, interface design, logos, and brand
              elements, is owned by or licensed to Outside.vip and protected by applicable
              intellectual property laws. You may not copy, modify, reverse engineer, or use
              Outside.vip branding without prior written permission.
            </p>
            <p>
              Organizers retain ownership of the text, event descriptions, logos, and images they
              upload. By publishing content on Outside.vip, you grant Outside.vip a nonexclusive,
              worldwide, royalty free licence to host, store, display, resize, reproduce, and
              distribute that content as needed to operate the platform, generate ticket passes,
              display discovery listings, and render event share previews.
            </p>
          </PolicySection>

          <PolicySection number="15" title="Platform Availability and Service Changes">
            <p>
              We work to keep Outside.vip reliable, but we do not guarantee uninterrupted, error
              free, or continuous operation. We may modify, suspend, or discontinue features, update
              fee structures for future orders, or perform maintenance and security updates from
              time to time without liability for temporary downtime or service changes.
            </p>
          </PolicySection>

          <PolicySection number="16" title="Account Suspension and Termination">
            <p>
              Outside.vip may suspend or disable user accounts, revoke active sessions, unpublish
              or restrict events, or limit platform access if we reasonably believe you have
              violated these Terms, engaged in fraud or abusive conduct, created a security or
              financial risk, or where required by law or payment partner rules.
            </p>
            <p>
              You may stop using Outside.vip at any time or request account assistance by contacting
              support. Suspension or termination does not extinguish accrued financial obligations,
              dispute liabilities, or our retention of order, ledger, and audit records as described
              in the{' '}
              <Link
                to="/terms/privacy-policy"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                Privacy Policy
              </Link>
              .
            </p>
          </PolicySection>

          <PolicySection number="17" title="Third Party Services">
            <p>
              Outside.vip integrates with third party services to operate the platform, including
              Stripe for payments and connected accounts, Resend for transactional email delivery,
              Cloudinary for media hosting, Google Places for venue lookup, YouTube for optional
              embedded videos, and cloud database and hosting providers. Event pages may also link
              to external organizer websites.
            </p>
            <p>
              Outside.vip does not control and is not responsible for the availability, accuracy,
              terms, or practices of third party services or external websites.
            </p>
          </PolicySection>

          <PolicySection number="18" title="Disclaimers and Limitation of Liability">
            <p>
              To the fullest extent permitted by applicable law, Outside.vip is provided on an as is
              and as available basis without warranties of any kind, whether express, implied, or
              statutory, including implied warranties of merchantability, fitness for a particular
              purpose, and noninfringement.
            </p>
            <p>
              To the fullest extent permitted by applicable law, Outside.vip will not be liable for
              any indirect, incidental, special, consequential, or punitive damages, or for loss of
              profits, revenue, data, or goodwill arising out of your use of the platform or any
              listed event. Outside.vip is not responsible for the acts, omissions, cancellations,
              safety conditions, or event delivery of independent organizers or venues. Nothing in
              these Terms limits liability that cannot legally be excluded or restricted under
              applicable consumer law.
            </p>
          </PolicySection>

          <PolicySection number="19" title="Indemnification">
            <p>
              You agree to defend, indemnify, and hold harmless Outside.vip and its operators,
              officers, and personnel from and against any claims, damages, losses, liabilities,
              and reasonable expenses arising from your breach of these Terms, your violation of
              applicable law or third party rights, content you submit to the platform, or, if you
              are an organizer, any event you list, promote, cancel, or operate through Outside.vip.
            </p>
          </PolicySection>

          <PolicySection number="20" title="Disputes and Governing Law">
            <p>
              If you have a dispute regarding an event or ticket purchase, please contact the event
              organizer first. For platform related concerns, contact Outside.vip Support at{' '}
              <a
                href="mailto:outsidevip.events@gmail.com"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                outsidevip.events@gmail.com
              </a>{' '}
              so we can try to resolve the issue informally.
            </p>
            <p>
              Formal corporate registration for Outside.vip is currently in progress; accordingly, a
              designated governing law and exclusive dispute venue have not yet been finalized and
              will be specified in an updated version of these Terms upon completion of registration.
              Until updated, disputes remain subject to applicable law, and nothing in these Terms
              limits mandatory consumer protection rights available in your jurisdiction.
            </p>
          </PolicySection>

          <PolicySection number="21" title="Changes to These Terms">
            <p>
              We may revise these Terms of Service periodically to reflect changes to Outside.vip,
              payment or operational processes, corporate registration details, or legal
              requirements. Updated Terms take effect when posted on this page with a revised
              effective date, and your continued use of Outside.vip after posting constitutes
              acceptance of the updated Terms.
            </p>
          </PolicySection>

          <PolicySection number="22" title="Contact Information">
            <p>
              If you have questions about these Terms of Service or need assistance with Outside.vip,
              please contact:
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

export default TermsOfServicePage;
