/**
 * Public survey answer router (MVP-012): the two calls behind /feedback/<token>, no sign-in.
 *
 * The token is the only input that finds a survey (strict schemas: no tenant or id from the body).
 * Unknown, unsent, used and expired links answer with a status, never an error that tells a probe
 * more than that. The only tenant data returned is the company name. A per-IP throttle (hashed IP)
 * runs before any database read. The client address comes from the general limiter's helper
 * (x-real-ip, else the configured trusted hop), so visitors behind one proxy are not merged.
 */
import { createTRPCRouter, publicProcedure } from '../../trpc';
import {
  publicSurveyLookupSchema,
  publicSurveySubmitSchema,
  publicSurveyUnsubscribeSchema,
} from '@intelliflow/validators';
import { PublicRateLimiter } from '../../security/public-rate-limiter';
import { getRateLimitClientId } from '../../middleware/rate-limit';
import {
  lookupPublicSurvey,
  submitPublicSurvey,
  unsubscribeFromSurveys,
  type SurveyDb,
} from './survey-service';

export const surveyLookupLimiter = new PublicRateLimiter({ windowMs: 250 });
export const surveySubmitLimiter = new PublicRateLimiter({ windowMs: 2000 });

function ipKey(req: Request | undefined): string {
  const salt = process.env.PUBLIC_FEEDBACK_IP_SALT ?? 'mvp-012-dev-salt';
  return PublicRateLimiter.hashIp(getRateLimitClientId(req), salt);
}

export const publicSurveyRouter = createTRPCRouter({
  get: publicProcedure.input(publicSurveyLookupSchema).query(async ({ ctx, input }) => {
    surveyLookupLimiter.check(ipKey(ctx.req));
    return lookupPublicSurvey(ctx.prisma as unknown as SurveyDb, input.token);
  }),

  submit: publicProcedure.input(publicSurveySubmitSchema).mutation(async ({ ctx, input }) => {
    surveySubmitLimiter.check(ipKey(ctx.req));
    return submitPublicSurvey(ctx.prisma as unknown as SurveyDb, input);
  }),

  unsubscribe: publicProcedure
    .input(publicSurveyUnsubscribeSchema)
    .mutation(async ({ ctx, input }) => {
      surveySubmitLimiter.check(ipKey(ctx.req));
      return unsubscribeFromSurveys(ctx.prisma as unknown as SurveyDb, input.token);
    }),
});
