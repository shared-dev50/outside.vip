import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Mail, Globe } from 'lucide-react';

const PAGE_TITLE = 'Privacy Policy | Outside.vip';
const PAGE_DESCRIPTION =
  'Read the Outside.vip Privacy Policy explaining how we collect, use, store, share, and protect personal information across event ticketing and organizer services.';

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

export const PrivacyPolicyPage: React.FC = () => {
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
            Outside.vip Privacy Policy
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
              Outside.vip is an online event discovery and ticketing platform that connects event
              organizers with ticket purchasers and attendees.
            </p>
            <p>
              This Privacy Policy explains what personal information Outside.vip collects, how we
              use and store it, when it is shared with event organizers or third party service
              providers, and how you can contact us regarding your information.
            </p>
            <p>
              When you purchase tickets or register for an event through Outside.vip, both
              Outside.vip and the independent event organizer hosting that event may handle certain
              information about your order. Third party services such as Stripe also process
              information directly under their own terms and privacy policies.
            </p>
          </PolicySection>

          <PolicySection number="2" title="Information We Collect">
            <p>
              Depending on how you use Outside.vip, whether browsing events, purchasing tickets,
              joining a waitlist, contacting support, or organizing an event, we collect the
              following categories of information:
            </p>
            <ul className="list-disc pl-5 space-y-2">
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Account and profile information:
                </strong>{' '}
                When you create an account, we require your name, email address, and password
                (stored in hashed form). You may optionally add a profile image URL, and organizers
                may provide an organizer display name, bio, website URL, logo URL, and social media
                handles. We also record account roles, verification status, and event team or staff
                invitations.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Ticket purchases, orders, and waitlist entries:
                </strong>{' '}
                To complete a ticket checkout, we require the purchaser&apos;s full name, email
                address, and phone number, along with selected ticket tiers and quantities. You may
                optionally opt in at checkout to receive updates from the event organizer. For
                sold out tiers, waitlist entries require your name and email address and allow an
                optional phone number. We also store order numbers, access tokens, ticket pass
                tokens, attendee names and emails, and refund history.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Check in and attendance records:
                </strong>{' '}
                When a ticket is scanned at an event, we record the scan timestamp, validation
                result, the authorized scanner account, and any check in notes.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Organizer business and payout details:
                </strong>{' '}
                Organizers who sell paid tickets connect an account through Stripe Connect Express.
                We store connected account status metadata (such as Stripe account ID, country,
                default currency, verification and capability status, and payout or transfer
                records). If an organizer submits organization or bank payout details through
                Outside.vip&apos;s payout details form, we store organization contact details and
                encrypted or masked bank account information.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Event content and uploaded media:
                </strong>{' '}
                Organizers submit event titles, descriptions, schedules, venue locations, optional
                age restriction labels, optional YouTube video links, and uploaded cover, gallery,
                or performer images.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Support and contact inquiries:
                </strong>{' '}
                When you use the website Contact form or email us, we receive your name, email
                address, subject, and message content.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Technical, session, and promotional link information:
                </strong>{' '}
                When you sign in, we store session metadata including IP address, browser user
                agent, and session activity timestamps. We also process hashed IP addresses for
                rate limiting and abuse prevention, maintain operational HTTP request logs and
                administrative audit logs (which may include IP addresses), and, when you visit an
                organizer&apos;s promotional short link (<code>/r/...</code>), record a hashed
                visitor identifier, browser user agent, referring URL, and campaign parameters
                (such as UTM or ad click parameters) to attribute ticket sales.
              </li>
            </ul>
          </PolicySection>

          <PolicySection number="3" title="How We Use Your Information">
            <p>We use the information we collect to:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                Create and manage user and organizer accounts, verify email addresses, and enforce
                role based permissions.
              </li>
              <li>
                Process ticket orders, issue digital QR and PDF passes, manage waitlist offers,
                verify tickets at event check in, and process approved or automatic late payment
                refunds.
              </li>
              <li>
                Send transactional emails, including email verification codes, one time sign in
                codes, password resets, order confirmations, refund confirmations or manual review
                notices, event cancellation notices, waitlist notifications, and team or staff
                invitations.
              </li>
              <li>
                Enable organizers to manage their events, view orders and attendee lists, track
                promotional link performance, and receive payouts through Stripe Connect.
              </li>
              <li>
                Protect the platform against fraud, spam, unauthorized access, and abuse through
                authentication controls, CSRF protection, rate limiting, and audit logging.
              </li>
              <li>
                Respond to support requests, resolve technical or payment issues, and maintain
                financial and accounting records.
              </li>
            </ul>
            <p>
              We only record marketing consent for an event organizer when you explicitly check the
              optional consent box during checkout.
            </p>
          </PolicySection>

          <PolicySection number="4" title="Payments and Payment Processing">
            <p>
              Paid ticket checkouts and organizer payouts on Outside.vip are processed through{' '}
              <strong className="text-stone-900 dark:text-[#F3F1EC]">Stripe</strong>.
            </p>
            <p>
              When you pay using a credit or debit card, Apple Pay, or Google Pay, your payment
              card numbers, security codes, and wallet credentials are entered directly into
              Stripe hosted payment fields and submitted directly to Stripe. Outside.vip does not
              collect or store your full payment card number or security code.
            </p>
            <p>
              To create and reconcile payments, Outside.vip sends Stripe the order amount,
              currency, event and order description, your email address for receipts, and internal
              order and fee references. Stripe returns payment transaction identifiers (such as
              PaymentIntent, charge, balance transaction, and refund IDs), amounts, currencies,
              statuses, fee details, and webhook event payloads, which Outside.vip retains to
              fulfill orders, track settlements, handle refunds, and maintain financial records.
            </p>
            <p>
              For event organizers, identity verification, tax information, and bank onboarding for
              payouts are collected directly by Stripe through Stripe Connect Express. Outside.vip
              receives account status updates, connected account identifiers, verification
              requirement summaries, transfer records, and payout status information (including
              masked bank destination references) so we can manage eligibility and organizer
              withdrawals.
            </p>
          </PolicySection>

          <PolicySection number="5" title="How We Share Information">
            <p>
              We share personal information only where needed to operate the platform and deliver
              events:
            </p>
            <ul className="list-disc pl-5 space-y-2">
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  With event organizers and authorized event personnel:
                </strong>{' '}
                When you purchase tickets or join a waitlist for an event, the event organizer and
                authorized event administrators can view your order details, including your name,
                email address, phone number, ticket types, order and refund status, and check in
                status, to manage the event and support attendees. Authorized door check in staff
                can view attendee name, email, ticket tier, and validation status when scanning
                passes. Organizers and event teams do not receive your full payment card details.
                Event hosts using promotional links see aggregated link performance metrics rather
                than buyer contact records.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  With payment and infrastructure service providers:
                </strong>{' '}
                We share relevant information with third party providers that power payments,
                email delivery, image hosting, venue search, databases, session storage, and web
                hosting, as described in Section 12.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  For legal, safety, or enforcement reasons:
                </strong>{' '}
                We may disclose information if required to do so by law, court order, or lawful
                government request, or where reasonably necessary to investigate fraud, enforce our
                terms, or protect the rights, property, or safety of Outside.vip, event organizers,
                attendees, or the public.
              </li>
            </ul>
            <p>
              Our codebase does not include third party advertising networks or data broker sharing
              for selling personal information.
            </p>
          </PolicySection>

          <PolicySection number="6" title="Cookies and Similar Technologies">
            <p>
              Outside.vip uses a small set of first party cookies and browser storage mechanisms to
              keep the platform functional and secure:
            </p>
            <ul className="list-disc pl-5 space-y-2">
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Authentication session cookie (<code>__Host-outside_sid</code>):
                </strong>{' '}
                A strictly necessary, HTTP only, secure, host only cookie used to keep signed in
                users authenticated across requests. Sessions expire automatically after a period
                of inactivity (30 minutes by default) or at the maximum session lifetime (7 days by
                default), and can be ended earlier by signing out or revoking sessions.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Promotional link attribution cookie (<code>outside_vid</code>):
                </strong>{' '}
                When a visitor clicks an organizer&apos;s promotional short link (
                <code>/r/...</code>), we set a first party, server signed, HTTP only cookie (valid
                for up to 365 days, with a 30 day event conversion attribution window) so organizers
                can measure which promotional links led to ticket purchases.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Browser local and session storage:
                </strong>{' '}
                We use <code>localStorage</code> solely to remember your Light, Dark, or System
                theme preference, and <code>sessionStorage</code> temporarily to remember access
                tokens for password protected events during your browser session.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Third party cookies from embedded services:
                </strong>{' '}
                Stripe payment elements and optional embedded YouTube event videos may set or read
                their own cookies or technical identifiers when loaded, subject to those
                providers&apos; own policies.
              </li>
            </ul>
            <p>
              Outside.vip does not currently embed third party web analytics suites or advertising
              tracking pixels on the website.
            </p>
          </PolicySection>

          <PolicySection number="7" title="Data Storage and Security">
            <p>
              Outside.vip stores core application data in PostgreSQL (hosted on Neon), manages
              active sessions and rate limiting state in Redis, and stores uploaded event images on
              Cloudinary. The frontend is hosted on Vercel and the backend API on Render.
            </p>
            <p>
              We implement technical and organizational safeguards designed to protect personal
              information, including:
            </p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                Transport security (HTTPS with HSTS), Content Security Policy (CSP), and strict{' '}
                <code>no-store</code> cache headers on sensitive authentication, organizer, and
                order endpoints.
              </li>
              <li>
                Password hashing using <code>bcrypt</code>, cryptographic hashing of one time
                verification and password reset tokens, and secure HTTP only session cookies with
                CSRF protection and session revocation controls.
              </li>
              <li>
                Role based and event scoped access controls, sliding window rate limiting, Stripe
                webhook signature verification, log redaction for sensitive tokens, and AES-256-GCM
                encryption for stored organizer bank account numbers where collected via the payout
                details form.
              </li>
            </ul>
            <p>
              No online service or transmission method can be guaranteed 100% secure. We encourage
              users to choose strong, unique passwords and protect their email accounts and order
              access links.
            </p>
          </PolicySection>

          <PolicySection number="8" title="Data Retention and Deletion">
            <p>
              We retain personal information for as long as reasonably necessary to operate your
              account, deliver events and tickets, process refunds and payouts, prevent fraud,
              resolve disputes, and meet accounting, tax, or legal obligations.
            </p>
            <p>
              In particular, completed order records, ticket and check in history, refund records,
              financial ledger entries, email delivery logs, and administrative audit logs are
              preserved for operational integrity, reconciliation, and dispute handling. Temporary
              session records and rate limit counters in Redis expire automatically based on their
              configured lifetimes.
            </p>
            <p>
              Outside.vip does not currently provide an automated self service account deletion or
              data export tool within the application. You can update your profile name or avatar,
              change your password, and sign out or revoke active sessions within your account. To
              request account deletion or deletion of personal information, please email{' '}
              <a
                href="mailto:outsidevip.events@gmail.com"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                outsidevip.events@gmail.com
              </a>
              . Deletion requests are reviewed and processed manually, and certain transaction,
              financial, or audit records may be retained where required for accounting, fraud
              prevention, dispute resolution, or legal compliance.
            </p>
          </PolicySection>

          <PolicySection number="9" title="International Data Transfers">
            <p>
              Outside.vip is developed and operated internationally, and our cloud infrastructure
              and third party service providers (including payment processing, database, hosting,
              media, and email providers) may process and store information in countries other than
              the country in which you reside, including the United States.
            </p>
            <p>
              Data protection laws in those countries may differ from the laws in your location. By
              using Outside.vip, you understand that your information may be transferred to and
              processed in jurisdictions where we or our service providers operate.
            </p>
          </PolicySection>

          <PolicySection number="10" title="Your Privacy Rights">
            <p>
              Depending on where you live and applicable law, you may have rights regarding your
              personal information, which may include requesting access to the personal information
              we hold about you, requesting correction of inaccurate information, requesting
              deletion of your information (subject to legal and financial record keeping
              exceptions), or withdrawing consent to optional organizer communications.
            </p>
            <p>
              To submit a privacy request or ask about your personal information, contact us at{' '}
              <a
                href="mailto:outsidevip.events@gmail.com"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                outsidevip.events@gmail.com
              </a>{' '}
              and include enough details (such as your account email or order number) to help us
              verify your identity and locate your records. If you previously opted in to receive
              updates from a specific event organizer, you may also contact that organizer directly
              to opt out of their communications.
            </p>
          </PolicySection>

          <PolicySection number="11" title="Children's Privacy">
            <p>
              Outside.vip is not directed to children under the age of 13 (or a higher minimum age
              where required by applicable law), and we do not knowingly collect personal
              information from children without appropriate authorization. Individual events listed
              on Outside.vip may display organizer specified age restrictions (such as 18+ or 21+),
              which are enforced by event organizers at admission; Outside.vip does not collect
              user dates of birth during account registration or checkout.
            </p>
            <p>
              If you believe a child has provided personal information through Outside.vip, please
              contact us at{' '}
              <a
                href="mailto:outsidevip.events@gmail.com"
                className="font-medium text-stone-900 dark:text-[#F3F1EC] underline decoration-stone-300 dark:decoration-[#3A4052] underline-offset-4 hover:decoration-stone-900 dark:hover:decoration-[#F3F1EC] transition-colors"
              >
                outsidevip.events@gmail.com
              </a>{' '}
              so we can review the request and take appropriate steps.
            </p>
          </PolicySection>

          <PolicySection number="12" title="Third Party Services and Links">
            <p>
              Outside.vip relies on third party service providers to deliver core platform
              functionality, including:
            </p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">Stripe:</strong> payment
                processing (cards, Apple Pay, Google Pay) and organizer connected account onboarding
                and payouts.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">Resend:</strong> delivery of
                transactional emails and contact form inquiries.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">Cloudinary:</strong> storage
                and delivery of event images uploaded by organizers.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Neon, Redis, Vercel, and Render:
                </strong>{' '}
                database hosting, session and rate limit caching, frontend hosting, and backend API
                hosting.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">
                  Google Places API and Google Fonts:
                </strong>{' '}
                venue location autocomplete for organizers (where configured) and web font delivery.
              </li>
              <li>
                <strong className="text-stone-900 dark:text-[#F3F1EC]">YouTube:</strong> optional
                embedded event videos added by organizers.
              </li>
            </ul>
            <p>
              Event pages and organizer profiles may also contain links to external organizer
              websites or social media pages. Outside.vip is not responsible for the privacy
              practices or content of third party websites or independent event organizers. We
              encourage you to review their privacy policies directly.
            </p>
          </PolicySection>

          <PolicySection number="13" title="Changes to This Privacy Policy">
            <p>
              We may update this Privacy Policy from time to time to reflect changes in our
              practices, features, service providers, or applicable legal requirements. When we
              make changes, we will publish the updated version on this page and update the
              effective date at the top.
            </p>
          </PolicySection>

          <PolicySection number="14" title="Contact Us">
            <p>
              If you have questions about this Privacy Policy, how Outside.vip handles personal
              information, or would like to submit a privacy request, please contact:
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

export default PrivacyPolicyPage;
