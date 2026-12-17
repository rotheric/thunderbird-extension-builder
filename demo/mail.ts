// The demo mailbox: one account with an Inbox and an Archive of invented mail (every name, company and domain is made up).
import { FakeMailbox, type FixtureMessage } from "../tests/doubles/mailbox";

const day = (d: number, h = 9, m = 0) => Date.UTC(2026, 11, d, h, m);
let n = 0;
const mail = (date: number, author: string, subject: string, text: string, read = false): FixtureMessage => ({
  headerMessageId: `demo-${++n}@mail.example`,
  date,
  author,
  subject,
  size: 800 + text.length,
  read,
  text,
});

const INBOX: FixtureMessage[] = [
  mail(day(16, 8, 12), "Billing <billing@northwind-supplies.example>", "Invoice 2026-114 overdue: second reminder",
    "Hello,\n\nour invoice 2026-114 over 240.00 EUR was due on 30 November and is still open. Please pay within seven days to avoid a late fee of 15 EUR.\n\nBank details are on the invoice.\n\nNorthwind Supplies, accounts receivable"),
  mail(day(16, 9, 40), "Clara Weiss <clara.weiss@harbor-legal.example>", "Lease renewal: please sign by Friday",
    "Hi,\n\nattached is the renewed office lease for 2027. The landlord needs the signed copy back by Friday 18 December, otherwise the current terms lapse and the rent goes up by 8%.\n\nLet me know if you want to go through clause 4 (early termination) before you sign.\n\nBest, Clara"),
  mail(day(16, 11, 5), "Tom Becker <tom@becker-family.example>", "Christmas dinner at our place?",
    "Hey!\n\nWe'd love to have you over on the 25th, around 6 pm. Bring nothing but good mood. Anna is making her famous duck. Can you tell us by the weekend whether you can make it?\n\nTom"),
  mail(day(15, 14, 20), "The Weekly Byte <news@weeklybyte.example>", "The Weekly Byte #212: ten gadgets for the holidays",
    "This week: ten gadgets under 50 EUR, a review of the new e-readers, and our favourite podcasts of the year. Unsubscribe at any time.", true),
  mail(day(15, 16, 45), "Sara Lind <sara.lind@acme-design.example>", "Website project: new draft and two questions",
    "Hi,\n\nthe second draft of the homepage is ready for review. Two questions before we continue: should the shop link stay in the main menu, and can you send the final logo files? We want to hand over to development on 21 December.\n\nThanks, Sara"),
  mail(day(15, 18, 2), "City Library <noreply@citylibrary.example>", "Reminder: two books due on 19 December",
    "Two items on your card are due on 19 December: 'The Long Way Home' and 'Gardening for Beginners'. You can renew them online once.", true),
  mail(day(14, 10, 30), "Sara Lind <sara.lind@acme-design.example>", "Website project: first draft",
    "Hi,\n\nhere is the first homepage draft for the website project. We went with the calmer colour scheme you liked. Feedback welcome until Tuesday.\n\nSara", true),
  mail(day(14, 12, 0), "Power & Light <service@powerlight.example>", "Your electricity bill for November",
    "Your November bill is 86.40 EUR. It will be debited from your account on 22 December. No action needed.", true),
  mail(day(13, 19, 15), "Mia Hoffmann <mia.h@runclub.example>", "Sunday run moved to 10 am",
    "Hi all, because of the frost the Sunday run starts an hour later, at 10 am, same meeting point by the lake. Mia", true),
  mail(day(13, 7, 55), "Travel Desk <bookings@railways.example>", "Your train ticket: Berlin to Hamburg, 22 December",
    "Booking confirmed. ICE 1074, Tuesday 22 December, departs Berlin Hbf 09:34, arrives Hamburg Hbf 11:20. Coach 7, seat 45. Please carry ID.", true),
];

const ARCHIVE: FixtureMessage[] = [
  mail(day(2, 9, 0), "Clara Weiss <clara.weiss@harbor-legal.example>", "Lease renewal: first draft",
    "Hi, the landlord sent a first draft of the 2027 lease. I'll review it and come back to you with comments next week. Clara", true),
  mail(day(1, 15, 30), "Northwind Supplies <billing@northwind-supplies.example>", "Invoice 2026-114",
    "Please find attached invoice 2026-114 over 240.00 EUR for the November office supplies, payable by 30 November.", true),
  mail(day(1, 8, 10), "HR Team <hr@mycompany.example>", "Holiday schedule 2026",
    "The office is closed from 24 December to 1 January. Please enter your remaining vacation days in the portal by 15 December.", true),
];

/** The mailbox, and the Inbox messages with their mailbox uids (for the demo's inbox screen). */
export function demoMailbox(): { mailbox: FakeMailbox; inbox: Array<{ uid: number; message: FixtureMessage }> } {
  const mailbox = new FakeMailbox().addAccount("Work").addFolder("Work", "/Inbox").addFolder("Work", "/Archive");
  const inbox = INBOX.map((message) => ({ uid: mailbox.add("Work", "/Inbox", message), message }));
  for (const m of ARCHIVE) mailbox.add("Work", "/Archive", m);
  return { mailbox, inbox };
}
