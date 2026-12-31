import { factory } from '../factory.ts';
import { dispatchDueJobs, type Rest } from '../reminder/dispatcher.ts';
import type { ReminderDb } from '../types.ts';
import { reminderActionHandlers } from './reminder-actions.ts';
import { reminderCommandHandlers } from './reminder-commands.ts';
import { reminderContextMenuHandlers } from './reminder-context-menu.ts';
import { reminderGuiBaseHandlers } from './reminder-gui-base.ts';
import { reminderGuiDetailHandlers } from './reminder-gui-details.ts';
import { reminderGuiManageHandlers } from './reminder-gui-manage.ts';

export const REMINDER_CRON = '* * * * *';

export async function runReminderCron(params: { db: ReminderDb | undefined; rest: Rest }): Promise<void> {
	if (!params.db) {
		console.error('REMINDER_DB binding is not configured.');
		return;
	}
	await dispatchDueJobs({ db: params.db, rest: params.rest });
}

export const reminderCron = factory.cron(REMINDER_CRON, async (c) => {
	await runReminderCron({ db: c.env.REMINDER_DB, rest: c.rest });
});

export const reminderInteractionHandlers = [
	...reminderCommandHandlers,
	...reminderActionHandlers,
	...reminderContextMenuHandlers,
	...reminderGuiBaseHandlers,
	...reminderGuiDetailHandlers,
	...reminderGuiManageHandlers,
];

export const reminderHandlers = [reminderCron, ...reminderInteractionHandlers];
