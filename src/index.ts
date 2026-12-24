import { factory } from './factory.ts';
import { diceHandlers } from './handlers/dice.ts';
import { reminderHandlers } from './handlers/reminder.ts';
import { transporterHandlers } from './handlers/transporter.ts';

export default factory.discord().loader([...transporterHandlers, ...reminderHandlers, ...diceHandlers]);
