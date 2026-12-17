# Recurring invoices

Recurring templates bill a client on a schedule, like FreshBooks recurring templates. Find them under **Invoices → Recurring Templates**.

Each template has:

- **A client, an amount and a line description.** Use `::month::`, `::year::` and `::day::` in the description, notes or terms to name the period. Offsets work too: `::month+1::`, `::year-1::`. They are filled in from each invoice's issue date, so "Hosting for ::month:: ::year::" becomes "Hosting for January 2027".
- **A frequency:** weekly, every 2 or 4 weeks, monthly, every 2 months, quarterly, every 6 months, yearly or every 2 years. Monthly and yearly templates keep their day of the month and clamp to short months: a template on the 31st bills on Feb 28.
- **A next issue date.** Early that morning (in the business time zone) the invoice is created, and the date moves on by the frequency.
- **What happens to each invoice:** either it's emailed to the client automatically (with the PDF attached if you choose) and marked sent, or it's saved as a draft for you to review and send.
- **Number of invoices:** stop after N invoices (the template is then marked completed), or leave it blank to bill until you stop it.
- **Payment due:** the number of days after issue that each invoice is due (30 by default).

**Generate Invoice Now** issues the next invoice immediately, as a draft dated today.

## Good to know

- **Email must be set up** (Settings → Email) for automatic sending. Without it, invoices are still created as drafts, and the failure is recorded so you can send them yourself.
- **No duplicates.** Each template and issue date is recorded before anything is created or sent, so a retry never bills or emails twice.
- **Catch-up.** If issue dates were missed (for example, you set a next date in the past), every missed invoice is created, but only the most recent one is emailed. A client never gets a burst of emails.
- **Pausing.** Set the status to Paused to stop issuing; set it back to Active to resume from the next issue date.
- **Moving from FreshBooks.** Imported templates arrive **Paused**, with FreshBooks' next issue date when it has one, so nothing is billed by both apps. When you're ready to move a client over, turn off their template in FreshBooks, then set the template to Active in Freshbos. A later re-import never changes a template you've set to Active.

Not yet: charging a saved card automatically (FreshBooks AutoPay).
