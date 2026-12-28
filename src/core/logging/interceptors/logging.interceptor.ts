import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { FastifyRequest } from "fastify";
import { ClsService } from "nestjs-cls";
import { catchError, Observable, tap, throwError } from "rxjs";
import { baseConfig } from "../../../config/base.config";
import { redactErrorUrl, redactStorageUrl } from "../../../common/helpers/storage-log";
import { AuthenticatedUser } from "../../../common/interfaces/authenticated.request.interface";
import { LogContext } from "../interfaces/logging.interface";
import { AppLoggingService } from "../services/logging.service";

// Extended request type that may have user attached by auth guard
interface RequestWithUser extends FastifyRequest {
  user?: AuthenticatedUser;
}

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly apiConfig = baseConfig.api;

  constructor(
    private readonly loggingService: AppLoggingService,
    private readonly clsService: ClsService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler<any>): Observable<any> {
    const startTime = Date.now();
    const request = context.switchToHttp().getRequest<RequestWithUser>();

    // Store start time and context on the raw request for the onSend hook
    (request as any).raw["requestStartTime"] = startTime;

    // Extract request details
    const requestId = (request.headers["x-request-id"] as string) || request.id;
    const requestPath = request.url;
    // The address as logs may carry it: no storage key, no signed link.
    const loggedPath = redactStorageUrl(requestPath);
    const requestMethod = request.method;
    const userIp = request.ip;
    const userAgent = request.headers["user-agent"];

    // Extract user context if authenticated (user may be attached by JWT guard)
    const userId = request.user?.userId;
    const companyId = request.user?.companyId;

    // Set up request context for logging with trace correlation
    const logContext: LogContext = {
      requestId,
      ip: userIp,
      userAgent,
      method: requestMethod,
      url: loggedPath,
      ...(userId && { userId }),
      ...(companyId && { companyId }),
    };

    // Set context in ClsService for the entire request lifecycle
    this.loggingService.setRequestContext(logContext);

    // Store full request URL for pagination links. When this request was proxied
    // from another service (e.g. api -> corpus), that caller forwards its own
    // public base URL via `x-forwarded-base-url` so the generated pagination
    // links point back through the caller (the URL the browser actually uses),
    // not at this service's own (possibly internal/localhost) address. Falls
    // back to this service's configured api url for direct, non-proxied calls.
    const forwardedBaseUrl = request.headers["x-forwarded-base-url"] as string | undefined;
    const paginationBaseUrl = forwardedBaseUrl || this.apiConfig?.url;
    if (paginationBaseUrl && this.clsService) {
      const apiUrl = paginationBaseUrl.replace(/\/$/, "");
      this.clsService.set("requestUrl", `${apiUrl}${requestPath}`);
    }

    return next.handle().pipe(
      tap(() => {
        // Success logging and context clearing are now handled in the onSend hook for accurate timing
        // Nothing to do here for successful requests
      }),
      catchError((error) => {
        const statusCode = error.status || error.statusCode || 500;
        const responseTime = Date.now() - startTime;

        // Extract validation errors if present (used for metadata only)
        const validationErrors =
          error.response?.message && Array.isArray(error.response.message) ? error.response.message : null;

        // Only log non-validation errors here, as HttpExceptionFilter handles validation error logging with details
        if (!validationErrors) {
          if (statusCode >= 500) {
            const loggedError = redactErrorUrl(error, requestPath);
            // Log error with structured logging (errors don't go through onSend hook)
            this.loggingService.logHttpError(requestMethod, loggedPath, loggedError, responseTime, userIp);

            // Enhanced error logging
            this.loggingService.errorWithContext(`Request failed`, loggedError, "HTTP_ERROR", {
              responseTime,
              statusCode,
              errorCode: error.code,
              errorType: error.constructor.name,
            });
          } else {
            // 4xx are client errors, not server faults: emit the access-log line
            // for the failed request at warn level, without a stack trace. The
            // error detail itself is logged (also at warn) by HttpExceptionFilter.
            // Stacks here are pure noise — e.g. a spec-compliant `405` on
            // `GET /mcp`, which stateless MCP servers are required to return.
            this.loggingService.warn(`${requestMethod} ${loggedPath} - ${statusCode} (${responseTime}ms)`, "HTTP", {
              httpMethod: requestMethod,
              httpUrl: loggedPath,
              httpStatusCode: statusCode,
              responseTimeMs: responseTime,
              clientIp: userIp,
              errorCode: error.code,
              errorType: error.constructor.name,
            });
          }
        }

        // Clear context after error
        this.loggingService.clearRequestContext();

        return throwError(() => error);
      }),
    );
  }
}
