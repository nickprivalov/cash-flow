import type { MatDialog } from '@angular/material/dialog';
import type { MatSnackBar } from '@angular/material/snack-bar';
import type { Api } from '../../core/api';
import { parseMoney, todayISO } from '../../core/format';
import type { Bucket } from '../../core/models';
import { PromptDialog, toastError } from '../../shared/dialogs';

/** Prompts for an amount and adds a contribution / withdrawal. Resolves true when something changed. */
export async function bucketMoneyAction(dialog: MatDialog, api: Api, snack: MatSnackBar, b: Bucket, kind: 'contribution' | 'withdrawal'): Promise<boolean> {
  const r = await PromptDialog.open(dialog, {
    title: kind === 'contribution' ? `Add to ${b.name}` : `Withdraw from ${b.name}`,
    fields: [
      { key: 'amount', label: 'Amount', type: 'money', required: true, value: kind === 'contribution' && b.monthlyContributionCents ? (b.monthlyContributionCents / 100).toFixed(2) : '' },
      { key: 'date', label: 'Date', type: 'date', value: todayISO(), required: true },
      { key: 'note', label: 'Note' },
    ],
    confirm: kind === 'contribution' ? 'Add' : 'Withdraw',
  });
  if (!r) return false;
  const cents = parseMoney(r['amount']);
  if (!cents) {
    toastError(snack, new Error('Unreadable amount'));
    return false;
  }
  try {
    await api.addBucketEntry(b.id, { amountCents: Math.abs(cents), kind, occurredOn: r['date'], note: r['note'] });
    return true;
  } catch (e) {
    toastError(snack, e);
    return false;
  }
}
