import "reflect-metadata";
import { ConsoleLogger, Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { json as jsonBody } from "express";
import { AppModule } from "./app.module.js";
import { ConfigError, loadConfig } from "./config/config.js";
import { CORS_EXPOSED_HEADERS } from "./cors.js";
import { GameNotFoundFilter } from "./filters/game-not-found.filter.js";
import { configureSecurity } from "./security-headers.js";

async function bootstrap(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(
        `olb-api cannot start: ${error.message}\n` +
          "Fix the environment and start the process again.\n",
      );
      process.exit(1);
    }
    throw error;
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: new ConsoleLogger({
      json: true,
      logLevels: [...config.logLevels],
    }),
  });

  app.enableCors({
    origin: config.corsOrigins,
    exposedHeaders: [...CORS_EXPOSED_HEADERS],
  });
  configureSecurity(app);
  // Behind the scaled gateway the client IP is in X-Forwarded-For. Only trust
  // it when explicitly configured; a direct deployment must not trust it.
  if (config.trustProxyHops !== false) {
    app.set("trust proxy", config.trustProxyHops);
  }
  // League import is the only endpoint that legitimately carries a whole
  // season: every roster entry, game summary and redaction. 10 MB holds a
  // large league with room to spare, and the parser is scoped to that route.
  app.use("/admin/import", jsonBody({ limit: "10mb" }));
  app.useBodyParser("json", { limit: "1mb" });
  app.useGlobalFilters(new GameNotFoundFilter());
  app.enableShutdownHooks();

  await app.listen(config.port);
  Logger.log(`olb-api listening on :${config.port}`, "bootstrap");
}

await bootstrap();
