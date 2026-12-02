/**
 * One-off: (re)send the automated overdue reminder for specific match-fee
 * invoices that are OVERDUE but never actually got a reminder sent/logged
 * (e.g. rows left with lastReminderAt stamped by the old flip code but no
 * PAYMENT_REMINDER event, so the normal pass skips them).
 *
 * It does exactly what you'd do by hand: clear lastReminderAt on the target
 * invoice(s), then run the real sendInitialOverdueReminders() pass so the
 * reminder email + in-app notification go out, a PAYMENT_REMINDER timeline
 * entry is logged, and lastReminderAt is re-stamped -- all by app logic.
 *
 * Only PaymentsModule is booted, so NO cron scheduler runs. Env is loaded from
 * backend/.env.production + backend/.env by ConfigModule, so just run from the
 * backend/ directory.
 *
 * Eligibility: the pass only picks invoices that are status=OVERDUE,
 * escalatedAt=null, and lastReminderAt=null. Escalated invoices already had
 * their final reminder and are left untouched (a warning is printed).
 *
 * Usage (from backend/, after build):
 *   # Dry-run: show the target(s) and whether they'd be reminded:
 *   node dist/scripts/resend-overdue-reminder.js --invoice <id> --invoice <id>
 *   # Actually clear lastReminderAt + send + log:
 *   node dist/scripts/resend-overdue-reminder.js --invoice <id> --apply
 */
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { PaymentsModule } from '../payments/payments.module.js';
import { PaymentsService } from '../payments/payments.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.production', '.env'],
    }),
    PaymentsModule,
  ],
})
class ResendReminderModule {}

type Args = { apply: boolean; invoiceIds: string[] };

function parseArgs(argv: string[]): Args {
  const args: Args = { apply: false, invoiceIds: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') args.apply = true;
    else if (a === '--invoice') args.invoiceIds.push(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (args.invoiceIds.length === 0) {
    throw new Error('Pass at least one --invoice <id>.');
  }
  return args;
}

function iso(d: Date | null | undefined): string {
  return d ? d.toISOString() : 'null';
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const ctx = await NestFactory.createApplicationContext(ResendReminderModule, {
    logger: ['error', 'warn'],
  });
  const prisma = ctx.get(PrismaService);
  const payments = ctx.get(PaymentsService);

  try {
    console.log(
      `\n=== ${args.apply ? 'APPLY' : 'DRY-RUN'} (${args.invoiceIds.length} invoice(s)) ===`,
    );

    const eligible: string[] = [];
    for (const id of args.invoiceIds) {
      const inv = await prisma.matchFeeInvoice.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          dueAt: true,
          lastReminderAt: true,
          escalatedAt: true,
          hostProfile: { select: { userId: true, user: { select: { email: true } } } },
          events: {
            where: { eventType: 'PAYMENT_REMINDER' },
            select: { occurredAt: true },
          },
        },
      });
      if (!inv) {
        console.log(`  ✗ ${id}: not found`);
        continue;
      }
      const reminders = inv.events.length;
      console.log(
        `  • ${id}\n      status=${inv.status}  dueAt=${iso(inv.dueAt)}\n      lastReminderAt=${iso(inv.lastReminderAt)}  escalatedAt=${iso(inv.escalatedAt)}\n      PAYMENT_REMINDER events so far=${reminders}  hostEmail=${inv.hostProfile?.user?.email ?? '?'}`,
      );
      if (inv.status !== 'OVERDUE') {
        console.log(`      ↳ skip: not OVERDUE`);
        continue;
      }
      if (inv.escalatedAt) {
        console.log(`      ↳ skip: already escalated (final reminder already sent)`);
        continue;
      }
      if (!inv.hostProfile?.userId || !inv.hostProfile.user?.email) {
        console.log(`      ↳ skip: host has no userId/email to notify`);
        continue;
      }
      console.log(`      ↳ eligible: will clear lastReminderAt and resend`);
      eligible.push(id);
    }

    if (eligible.length === 0) {
      console.log('\nNothing eligible to resend.');
      return;
    }

    if (!args.apply) {
      console.log('\nDry-run only. Re-run with --apply to clear lastReminderAt and send.');
      return;
    }

    // Clear lastReminderAt on the eligible targets so the pass picks them up.
    await prisma.matchFeeInvoice.updateMany({
      where: { id: { in: eligible } },
      data: { lastReminderAt: null },
    });
    console.log(`\nCleared lastReminderAt on ${eligible.length} invoice(s). Running pass...`);

    // NOTE: this pass reminds EVERY overdue invoice with lastReminderAt=null,
    // not only the targets. On a live DB other overdue invoices normally
    // already have lastReminderAt set, so in practice only the targets fire,
    // but any genuinely un-reminded overdue invoice would (correctly) be
    // reminded too.
    const { sent } = await payments.sendInitialOverdueReminders();
    console.log(`Pass sent ${sent} reminder(s) in total.`);

    for (const id of eligible) {
      const inv = await prisma.matchFeeInvoice.findUnique({
        where: { id },
        select: {
          lastReminderAt: true,
          events: { where: { eventType: 'PAYMENT_REMINDER' }, select: { occurredAt: true } },
        },
      });
      console.log(
        `  ✓ ${id}: lastReminderAt=${iso(inv?.lastReminderAt)}  PAYMENT_REMINDER events=${inv?.events.length ?? 0}`,
      );
    }
    console.log('\nDone.');
  } finally {
    await ctx.close();
  }
}

main().catch((err) => {
  console.error('resend-overdue-reminder failed:', err);
  process.exit(1);
});
