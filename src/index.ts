import { runAutoDeleteCron } from './auto-delete/dispatcher.ts';
import { factory } from './factory.ts';
import { diceHandlers } from './handlers/dice.ts';
import { letterHandlers } from './handlers/letter.ts';
import { omikujiHandlers, runNewYearCron } from './handlers/omikuji.ts';
import { REMINDER_CRON, reminderInteractionHandlers, runReminderCron } from './handlers/reminder.ts';
import { transporterHandlers } from './handlers/transporter.ts';

const appCron = factory.cron(REMINDER_CRON, async (c) => {
	const results = await Promise.allSettled([
		runNewYearCron({
			db: c.env.REMINDER_DB,
			rest: c.rest,
			channelId: c.env.NEW_YEAR_CHANNEL_ID,
			testChannelId: c.env.NEW_YEAR_TEST_CHANNEL_ID,
		}),
		runReminderCron({
			db: c.env.REMINDER_DB,
			rest: c.rest,
		}),
		runAutoDeleteCron({
			db: c.env.REMINDER_DB,
			rest: c.rest,
			rulesRaw: c.env.AUTO_DELETE_RULES,
		}),
	]);
	for (const result of results) {
		if (result.status === 'rejected') {
			console.error('Unexpected error in scheduled cron task:', result.reason);
		}
	}
});

export default factory
	.discord()
	.loader([
		...transporterHandlers,
		...reminderInteractionHandlers,
		...diceHandlers,
		...omikujiHandlers,
		...letterHandlers,
		appCron,
	]);
