import type { NBAActionType as NextStepCode } from '@intelliflow/domain';
import type { NBAActionType } from '@intelliflow/ui';

/** The card's kind of step for each code the next-best-action agent can store. */
const CARD_TYPES: Record<NextStepCode, NBAActionType> = {
  CALL: 'CALL',
  EMAIL: 'EMAIL',
  SCHEDULE_MEETING: 'MEETING',
  SEND_PROPOSAL: 'SEND_PROPOSAL',
  FOLLOW_UP: 'EMAIL',
  ESCALATE: 'ESCALATE',
  NURTURE: 'EMAIL',
  CLOSE_DEAL: 'CALL',
  RE_ENGAGE: 'EMAIL',
  PROVIDE_DEMO: 'SCHEDULE_DEMO',
  SEND_CONTENT: 'EMAIL',
  RESEARCH: 'WAIT',
  WAIT: 'WAIT',
};

/** The kind the agent chose. Null when the step has no code, so it has to be read from the text. */
export function nextStepCardType(code: NextStepCode | null | undefined): NBAActionType | null {
  return code ? CARD_TYPES[code] : null;
}
