import "reflect-metadata";
import { ConsoleLogger, Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module.js";
import { configureBodyParsers } from "./body-parsers.js";
import { ConfigError, getConfig } from "./config/config.js";
import { CORS_EXPOSED_HEADERS } from "./cors.js";
import { GameNotFoundFilter } from "./filters/game-not-found.filter.js";
import { configureSecurity } from "./security-headers.js";
import { databaseUrlNeedsTls } from "./store/pg.js";

async function bootstrap(): Promise<void> {
  let config;
  try {
    config = getConfig();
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

  if (
    config.nodeEnv === "production" &&
    config.databaseUrl !== null &&
    !config.pgSsl &&
    databaseUrlNeedsTls(config.databaseUrl)
  ) {
    Logger.warn(
      "PGSSL is disabled while the database host is not loopback; database traffic is unencrypted",
      "bootstrap",
    );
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
  configureBodyParsers(app);
  app.useGlobalFilters(new GameNotFoundFilter());
  app.enableShutdownHooks();

  await app.listen(config.port);
  Logger.log(`olb-api listening on :${config.port}`, "bootstrap");
}

await bootstrap();
