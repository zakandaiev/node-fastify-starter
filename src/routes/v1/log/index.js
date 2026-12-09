import {
  checkSource,
  postError,
  postErrorSchema,
  readReportMax,
} from './controller.js';

export default async function useLogRoutes(fastify) {
  const { report } = fastify.config.rateLimit.routes;

  fastify.post('/error', {
    schema: postErrorSchema,
    security: { auth: false, rateLimit: { max: readReportMax, window: report.window } },
    bodyLimit: fastify.config.alert.intake.bodyLimit,
    preParsing: checkSource,
  }, postError);
}
