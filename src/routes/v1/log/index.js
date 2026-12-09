import * as controller from './controller.js';

export default async function useLogRoutes(fastify) {
  const { report } = fastify.config.rateLimit.routes;

  fastify.post('/error', {
    schema: controller.postErrorSchema,
    security: { auth: false, rateLimit: { max: controller.readReportMax, window: report.window } },
    bodyLimit: fastify.config.alert.intake.bodyLimit,
    preParsing: controller.checkSource,
  }, controller.postError);
}
