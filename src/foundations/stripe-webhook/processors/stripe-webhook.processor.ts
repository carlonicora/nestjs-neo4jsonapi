import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject, Optional } from "@nestjs/common";
import { Job } from "bullmq";
import { ClsService } from "nestjs-cls";
import Stripe from "stripe";
import {
  REFERRAL_COMPLETION_HANDLER,
  ReferralCompletionHandler,
} from "../interfaces/referral-completion-handler.interface";
import { QueueId } from "../../../config/enums/queue.id";
import { AppLoggingService } from "../../../core/logging";
import { WebSocketService } from "../../../core/websocket/services/websocket.service";
import { CompanyRepository } from "../../company/repositories/company.repository";
import { StripeCustomerRepository } from "../../stripe-customer/repositories/stripe-customer.repository";
import { StripeInvoiceRepository } from "../../stripe-invoice/repositories/stripe-invoice.repository";
import { StripeInvoiceAdminService } from "../../stripe-invoice/services/stripe-invoice-admin.service";
import { StripeInvoiceApiService } from "../../stripe-invoice/services/stripe-invoice-api.service";
import {
  BILLING_CONFIG,
  DEFAULT_BILLING_CONFIG,
  ResolvedBillingConfig,
} from "../../billing/interfaces/billing.config.interface";
import { StripePriceRepository } from "../../stripe-price/repositories/stripe-price.repository";
import { StripeSubscriptionRepository } from "../../stripe-subscription/repositories/stripe-subscription.repository";
import { FeatureSyncService } from "../../stripe-subscription/services/feature-sync.service";
import { StripeSubscriptionAdminService } from "../../stripe-subscription/services/stripe-subscription-admin.service";
import { TokenAllocationService } from "../../stripe-subscription/services/token-allocation.service";
import { StripeService } from "../../stripe/services/stripe.service";
import { StripeWebhookEventRepository } from "../repositories/stripe-webhook-event.repository";
import { StripeWebhookNotificationService } from "../services/stripe-webhook-notification.service";
import { STRIPE_UNPAID_ATTEMPT_CANCELLATION_COMMENT } from "../../stripe-subscription/entities/stripe-subscription.meta";

export interface StripeWebhookJobData {
  webhookEventId: string;
  stripeEventId: string;
  eventType: string;
  payload: Record<string, any>;
  // The event's data.previous_attributes: the fields an *.updated event changed, with their old values
  previousAttributes?: Record<string, any>;
}

@Processor(QueueId.BILLING_WEBHOOK, { concurrency: 5, lockDuration: 1000 * 60 })
export class StripeWebhookProcessor extends WorkerHost {
  constructor(
    private readonly stripeWebhookEventRepository: StripeWebhookEventRepository,
    private readonly subscriptionService: StripeSubscriptionAdminService,
    private readonly stripeCustomerRepository: StripeCustomerRepository,
    private readonly subscriptionRepository: StripeSubscriptionRepository,
    private readonly stripeInvoiceRepository: StripeInvoiceRepository,
    private readonly stripePriceRepository: StripePriceRepository,
    private readonly notificationService: StripeWebhookNotificationService,
    private readonly tokenAllocationService: TokenAllocationService,
    private readonly featureSyncService: FeatureSyncService,
    private readonly stripeService: StripeService,
    private readonly companyRepository: CompanyRepository,
    private readonly stripeInvoiceAdminService: StripeInvoiceAdminService,
    private readonly logger: AppLoggingService,
    private readonly cls: ClsService,
    private readonly webSocketService: WebSocketService,
    private readonly stripeInvoiceApiService: StripeInvoiceApiService,
    @Optional()
    @Inject(REFERRAL_COMPLETION_HANDLER)
    private readonly referralCompletionHandler?: ReferralCompletionHandler,
    @Optional()
    @Inject(BILLING_CONFIG)
    private readonly billingConfig?: ResolvedBillingConfig,
  ) {
    super();
  }

  private get config(): ResolvedBillingConfig {
    return this.billingConfig ?? DEFAULT_BILLING_CONFIG;
  }

  @OnWorkerEvent("active")
  onActive(job: Job<StripeWebhookJobData>) {
    this.logger.debug(`Processing webhook ${job.data.eventType} (ID: ${job.data.stripeEventId})`);
  }

  @OnWorkerEvent("failed")
  onError(job: Job<StripeWebhookJobData>) {
    this.logger.error(
      `Error processing webhook ${job.data.eventType} (ID: ${job.data.stripeEventId}). Reason: ${job.failedReason}`,
    );
  }

  @OnWorkerEvent("completed")
  onCompleted(job: Job<StripeWebhookJobData>) {
    this.logger.debug(`Completed webhook ${job.data.eventType} (ID: ${job.data.stripeEventId})`);
  }

  async process(job: Job<StripeWebhookJobData>): Promise<void> {
    const { webhookEventId, eventType, payload, previousAttributes } = job.data;

    // Wrap in CLS context for repository operations that require it
    await this.cls.run(async () => {
      try {
        await this.stripeWebhookEventRepository.updateStatus({
          id: webhookEventId,
          status: "processing",
        });

        await this.handleEvent(eventType, payload, previousAttributes);

        await this.stripeWebhookEventRepository.updateStatus({
          id: webhookEventId,
          status: "completed",
          processedAt: new Date(),
        });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error";
        this.logger.error(`Failed to process webhook ${eventType}: ${errorMessage}`);

        await this.stripeWebhookEventRepository.updateStatus({
          id: webhookEventId,
          status: "failed",
          error: errorMessage,
          incrementRetryCount: true,
        });

        throw error;
      }
    });
  }

  private async handleEvent(
    eventType: string,
    payload: Record<string, any>,
    previousAttributes?: Record<string, any>,
  ): Promise<void> {
    switch (eventType) {
      case "customer.subscription.created":
      case "customer.subscription.deleted":
        await this.handleSubscriptionEvent(payload as Stripe.Subscription);
        break;

      case "customer.subscription.updated":
        await this.handleSubscriptionEvent(payload as Stripe.Subscription, previousAttributes);
        break;

      case "customer.subscription.trial_will_end":
        await this.handleTrialWillEndEvent(payload as Stripe.Subscription);
        break;

      case "invoice.created":
      case "invoice.finalized":
      case "invoice.updated":
      case "invoice.sent":
      case "invoice.paid":
      case "invoice.payment_failed":
        await this.handleInvoiceEvent(eventType, payload as Stripe.Invoice);
        break;

      case "customer.updated":
      case "customer.deleted":
        await this.handleCustomerEvent(eventType, payload as Stripe.Customer);
        break;

      case "payment_intent.succeeded":
      case "payment_intent.payment_failed":
        await this.handlePaymentIntentEvent(eventType, payload as Stripe.PaymentIntent);
        break;

      default:
        this.logger.debug(`Unhandled webhook event type: ${eventType}`);
    }
  }

  private async handleSubscriptionEvent(
    subscription: Stripe.Subscription,
    previousAttributes?: Record<string, any>,
  ): Promise<void> {
    // Get previous subscription state (trial status, and the price fallback below)
    const previousSubscription = await this.subscriptionRepository.findByStripeSubscriptionId({
      stripeSubscriptionId: subscription.id,
    });

    // Get current price ID from Stripe subscription
    const currentStripePriceId = subscription.items?.data?.[0]?.price?.id;
    const priceAmount = subscription.items?.data?.[0]?.price?.unit_amount;

    // Sync subscription from Stripe
    await this.subscriptionService.syncSubscriptionFromStripe({
      stripeSubscriptionId: subscription.id,
    });

    // Update company subscription status based on Stripe subscription status
    try {
      const stripeCustomerId =
        typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;

      if (stripeCustomerId) {
        const stripeCustomer = await this.stripeCustomerRepository.findByStripeCustomerId({
          stripeCustomerId,
        });

        if (stripeCustomer) {
          const company = await this.companyRepository.findByStripeCustomerId({
            stripeCustomerId: stripeCustomer.id,
          });

          if (company) {
            // NOTE: We do NOT mark isActiveSubscription=true here based on subscription status.
            // The subscription should only be marked active when payment is confirmed (invoice.paid).
            // The TokenAllocationService.allocateTokensOnPayment handles setting isActiveSubscription=true.

            // Failed-card grace: while Stripe retries a renewal, a customer who has paid before keeps access.
            // A failed first payment after a trial has nothing to keep, so it still cuts off at once.
            let keepsAccess = false;
            if (subscription.status === "past_due" && this.config.failedCardGrace) {
              keepsAccess = await this.stripeInvoiceApiService.hasPaidInvoice({ stripeCustomerId });
              if (keepsAccess) {
                this.logger.log(
                  `Company ${company.id}: subscription ${subscription.id} is past_due, access kept while Stripe retries`,
                );
              }
            }

            // Handle subscription end states: canceled, past_due (unless grace keeps access), unpaid, incomplete_expired
            const isEndState =
              ["canceled", "unpaid", "incomplete_expired"].includes(subscription.status) ||
              (subscription.status === "past_due" && !keepsAccess);

            // Detect trial-to-active transition with $0 price (trial ended without valid paid subscription)
            // When a trial ends with a $0 price, Stripe transitions status from 'trialing' to 'active'
            // but this doesn't represent a valid paid subscription - it's just the trial ending
            const wasTrialing = previousSubscription?.status === "trialing";
            const isNowActive = subscription.status === "active";
            const isTrialEndedWithoutPayment =
              wasTrialing && isNowActive && (priceAmount === 0 || priceAmount === null || priceAmount === undefined);

            // A subscription that was never paid granted nothing, so ending it takes nothing away:
            // a first-payment attempt that expired unpaid, or one we cancelled because the customer retried.
            const neverPaid =
              subscription.status === "incomplete_expired" ||
              subscription.cancellation_details?.comment === STRIPE_UNPAID_ATTEMPT_CANCELLATION_COMMENT;

            // Another subscription of the company still grants access (a late or retried event
            // about an old subscription must not switch off the one the customer pays for now)
            const otherLiveSubscription = isEndState
              ? (
                  await this.subscriptionRepository.findByStripeCustomerId({ stripeCustomerId: stripeCustomer.id })
                ).some(
                  (sub) =>
                    sub.stripeSubscriptionId !== subscription.id &&
                    (sub.status === "active" || sub.status === "trialing"),
                )
              : false;

            if (isEndState && (neverPaid || otherLiveSubscription)) {
              this.logger.log(
                `Company ${company.id}: subscription ${subscription.id} ended (${subscription.status}) without deactivating ` +
                  `(reason: ${neverPaid ? "never_paid" : "other_subscription_active"})`,
              );
            }

            // Deactivate subscription if it's an end state OR if trial ended without valid payment
            const shouldDeactivate = (isEndState && !neverPaid && !otherLiveSubscription) || isTrialEndedWithoutPayment;
            const deactivationReason = isEndState ? subscription.status : "trial_ended_without_payment";

            if (shouldDeactivate) {
              await this.companyRepository.markSubscriptionStatus({
                companyId: company.id,
                isActiveSubscription: false,
              });
              this.logger.log(`Company ${company.id} subscription marked inactive (reason: ${deactivationReason})`);

              // Reset tokens to 0
              await this.companyRepository.updateTokens({
                companyId: company.id,
                monthlyCredits: 0,
                availableMonthlyCredits: 0,
              });
              this.logger.log(`Company ${company.id} tokens reset to 0 (reason: ${deactivationReason})`);

              // Remove features (non-blocking, smart removal)
              try {
                const featureResult = await this.featureSyncService.removeFeaturesOnSubscriptionEnd({
                  stripeSubscriptionId: subscription.id,
                });
                this.logger.log(
                  `Feature removal for subscription ${subscription.id}: ` +
                    `${featureResult.featuresRemoved?.length ?? 0} features removed (reason: ${deactivationReason})`,
                );
              } catch (error) {
                this.logger.error(
                  `Feature removal failed for ${subscription.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
                );
                // Don't throw - feature removal failure should not fail webhook
              }

              // Send trial ended notification (only for trial expirations, not other end states)
              if (isTrialEndedWithoutPayment) {
                const trialEndDate = subscription.trial_end ? new Date(subscription.trial_end * 1000) : new Date();

                // Schedule company deletion
                try {
                  await this.companyRepository.scheduleCompanyDeletion({
                    companyId: company.id,
                    endDate: trialEndDate,
                    reason: "trial_expired",
                  });
                  this.logger.log(`Scheduled deletion for company ${company.id} (trial_expired)`);
                } catch (error) {
                  this.logger.error(
                    `Failed to schedule deletion for ${company.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
                  );
                  // Don't throw - deletion scheduling failure shouldn't block webhook processing
                }

                // Send trial ended notification
                try {
                  await this.notificationService.sendTrialEndedEmail({
                    stripeCustomerId,
                    stripeSubscriptionId: subscription.id,
                    companyName: company.name ?? "Your company",
                    trialEndDate,
                  });
                } catch (error) {
                  this.logger.error(
                    `Failed to send trial ended notification for ${subscription.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
                  );
                  // Don't throw - notification failure shouldn't block webhook processing
                }
              }

              // Send WebSocket to refresh frontend after subscription deactivation
              try {
                await this.webSocketService.sendMessageToCompany(company.id, "company:subscription_updated", {
                  type: "company:subscription_updated",
                  companyId: company.id,
                });
              } catch (error) {
                this.logger.error(
                  `WebSocket notification failed for company ${company.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
                );
                // Don't throw - WebSocket failure should not fail webhook
              }

              // Schedule company deletion for subscription cancellation (not trial expiry)
              if (isEndState && subscription.status === "canceled") {
                const delayDays = this.config.deletion.afterSubscriptionEndedDays;
                const endDate = new Date();
                const dataRemovalDate = new Date(endDate);
                dataRemovalDate.setDate(dataRemovalDate.getDate() + delayDays);

                try {
                  await this.companyRepository.scheduleCompanyDeletion({
                    companyId: company.id,
                    endDate,
                    reason: "subscription_cancelled",
                    delayDays,
                  });
                  this.logger.log(`Scheduled deletion for company ${company.id} (subscription_cancelled)`);
                } catch (error) {
                  this.logger.error(
                    `Failed to schedule deletion for ${company.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
                  );
                  // Don't throw - deletion scheduling failure shouldn't block webhook processing
                }

                try {
                  await this.notificationService.sendSubscriptionCancelledEmail({
                    companyId: company.id,
                    dataRemovalDate,
                  });
                } catch (error) {
                  this.logger.error(
                    `Failed to send subscription ended notification for ${subscription.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
                  );
                  // Don't throw - notification failure shouldn't block webhook processing
                }
              }
            }
          } else {
            this.logger.warn(`Company not found for stripe customer ${stripeCustomerId}`);
          }
        } else {
          this.logger.warn(`Stripe customer ${stripeCustomerId} not found in database`);
        }
      }
    } catch (error) {
      this.logger.error(
        `Failed to update company subscription status for subscription ${subscription.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
      // Don't throw - status update failure should not fail webhook processing
    }

    // Detect price change and allocate prorated tokens.
    // The previous price comes from the event: changePlan writes the new price to the database during
    // the API request, before this job runs, so the stored price is already the new one on an upgrade.
    // The database value is only the fallback for an event that carries no previous items.
    if (currentStripePriceId) {
      const previousStripePriceId: string | undefined =
        previousAttributes?.items?.data?.[0]?.price?.id ?? previousSubscription?.stripePrice?.stripePriceId;

      if (previousStripePriceId && previousStripePriceId !== currentStripePriceId) {
        this.logger.log(
          `Price change detected for subscription ${subscription.id}: ${previousStripePriceId} -> ${currentStripePriceId}`,
        );

        // Find the new price in our database by Stripe price ID
        const newPrice = await this.stripePriceRepository.findByStripePriceId({
          stripePriceId: currentStripePriceId,
        });

        if (newPrice) {
          // Allocate prorated tokens (non-blocking - failures don't fail webhook)
          try {
            const result = await this.tokenAllocationService.allocateProratedTokensOnPlanChange({
              stripeSubscriptionId: subscription.id,
              newPriceId: newPrice.id,
            });
            if (result.success) {
              this.logger.debug(
                `Prorated token allocation successful for subscription ${subscription.id}: ${result.tokensAllocated} tokens`,
              );
            } else {
              this.logger.warn(
                `Prorated token allocation skipped for subscription ${subscription.id}: ${result.reason}`,
              );
            }
          } catch (error) {
            this.logger.error(
              `Prorated token allocation failed for subscription ${subscription.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
            );
            // Don't throw - token allocation failure should not fail webhook processing
          }
        } else {
          this.logger.warn(
            `New price ${currentStripePriceId} not found in database - skipping prorated token allocation`,
          );
        }

        // Replace the previous price's features with the new price's (non-blocking)
        try {
          const featureResult = await this.featureSyncService.replaceFeaturesOnPlanChange({
            stripeSubscriptionId: subscription.id,
            previousStripePriceId,
          });
          if (featureResult.success) {
            this.logger.debug(
              `Plan change feature sync for subscription ${subscription.id}: ${featureResult.featuresAdded?.length ?? 0} added, ${featureResult.featuresRemoved?.length ?? 0} removed`,
            );
          } else {
            this.logger.warn(
              `Plan change feature sync skipped for subscription ${subscription.id}: ${featureResult.reason}`,
            );
          }
        } catch (error) {
          this.logger.error(
            `Plan change feature sync failed for subscription ${subscription.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
          // Don't throw - feature sync failure should not fail webhook processing
        }
      }
    }
  }

  private async handleTrialWillEndEvent(subscription: Stripe.Subscription): Promise<void> {
    const stripeCustomerId =
      typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;

    if (!stripeCustomerId) {
      this.logger.warn(`Trial ending subscription ${subscription.id} has no customer ID`);
      return;
    }

    const trialEnd = subscription.trial_end;
    if (!trialEnd) {
      this.logger.warn(`Trial ending subscription ${subscription.id} has no trial_end date`);
      return;
    }

    this.logger.log(`Trial ending in 3 days for subscription ${subscription.id} (customer: ${stripeCustomerId})`);

    // Send reminder notification (non-blocking)
    try {
      await this.notificationService.sendTrialEndingReminderEmail({
        stripeCustomerId,
        stripeSubscriptionId: subscription.id,
        trialEndDate: new Date(trialEnd * 1000),
      });
    } catch (error) {
      this.logger.error(
        `Failed to send trial ending reminder for ${subscription.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }

  private async handleInvoiceEvent(eventType: string, invoice: Stripe.Invoice): Promise<void> {
    // Sync invoice from Stripe for all invoice events (creates or updates)
    await this.stripeInvoiceAdminService.syncInvoiceFromStripe({
      stripeInvoiceId: invoice.id,
    });

    const stripeCustomerId = typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id;

    if (!stripeCustomerId) {
      this.logger.warn(`Invoice ${invoice.id} has no customer ID`);
      return;
    }

    if (eventType === "invoice.payment_failed") {
      this.logger.warn(`Payment failed for invoice ${invoice.id} (customer: ${stripeCustomerId})`);

      // Find the invoice in our database
      const localInvoice = await this.stripeInvoiceRepository.findByStripeInvoiceId({
        stripeInvoiceId: invoice.id,
      });

      if (localInvoice) {
        // Update invoice status to failed and increment attempt count
        await this.stripeInvoiceRepository.updateByStripeInvoiceId({
          stripeInvoiceId: invoice.id,
          status: "uncollectible",
          attemptCount: invoice.attempt_count ?? 0,
          attempted: true,
        });

        // Send payment failure notification.
        // With grace on, only the first failed attempt sends it (Stripe retries send the same webhook again).
        try {
          if (!this.config.failedCardGrace) {
            await this.notificationService.sendPaymentFailedEmail({
              stripeCustomerId,
              stripeInvoiceId: invoice.id,
              amount: invoice.amount_due / 100, // Convert cents to dollars
              currency: invoice.currency,
              errorMessage: invoice.last_finalization_error?.message,
            });
          } else if (invoice.attempt_count === 1) {
            const keepsAccess = await this.stripeInvoiceApiService.hasPaidInvoice({ stripeCustomerId });
            await this.notificationService.sendPaymentFailedEmail({
              stripeCustomerId,
              stripeInvoiceId: invoice.id,
              amount: invoice.amount_due / 100, // Convert cents to dollars
              currency: invoice.currency,
              errorMessage: invoice.last_finalization_error?.message,
              keepsAccess,
            });
          } else {
            this.logger.debug(
              `Invoice ${invoice.id} failed attempt ${invoice.attempt_count ?? 0} - failure email already sent on attempt 1`,
            );
          }
        } catch (error) {
          this.logger.error(
            `Failed to send payment failure notification for invoice ${invoice.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
          // Don't throw - we don't want to fail the webhook processing just because email failed
        }
      } else {
        this.logger.warn(`Invoice ${invoice.id} not found in local database - skipping notification`);
      }
    }

    // In Stripe v20, subscription is nested under parent.subscription_details
    // Fallback to invoice.subscription for backwards compatibility and test data
    const subscriptionDetails = invoice.parent?.subscription_details;
    const directSubscription = (invoice as unknown as { subscription?: string | { id: string } }).subscription;

    // Try to get subscription ID from either location
    let subscriptionId: string | undefined;
    if (subscriptionDetails?.subscription) {
      subscriptionId =
        typeof subscriptionDetails.subscription === "string"
          ? subscriptionDetails.subscription
          : subscriptionDetails.subscription.id;
    } else if (directSubscription) {
      subscriptionId = typeof directSubscription === "string" ? directSubscription : directSubscription.id;
    }

    if (eventType === "invoice.paid" && subscriptionId) {
      // Sync subscription first
      await this.subscriptionService.syncSubscriptionFromStripe({
        stripeSubscriptionId: subscriptionId,
      });

      // Allocate tokens (non-blocking - failures don't fail webhook)
      try {
        const result = await this.tokenAllocationService.allocateTokensOnPayment({
          stripeSubscriptionId: subscriptionId,
        });
        if (result.success) {
          this.logger.debug(
            `Token allocation successful for subscription ${subscriptionId}: ${result.tokensAllocated} tokens`,
          );
        } else {
          this.logger.warn(`Token allocation skipped for subscription ${subscriptionId}: ${result.reason}`);
        }
      } catch (error) {
        this.logger.error(
          `Token allocation failed for subscription ${subscriptionId}: ${error instanceof Error ? error.message : "Unknown error"}`,
        );
        // Don't throw - token allocation failure should not fail webhook processing
      }

      // Sync features (non-blocking)
      let featureSyncCompanyId: string | undefined;
      try {
        const featureResult = await this.featureSyncService.syncFeaturesOnPayment({
          stripeSubscriptionId: subscriptionId,
        });
        featureSyncCompanyId = featureResult.companyId;
        if (featureResult.success && featureResult.featuresAdded?.length) {
          this.logger.debug(
            `Feature sync: ${featureResult.featuresAdded.length} features added for subscription ${subscriptionId}`,
          );
        }
      } catch (error) {
        this.logger.error(
          `Feature sync failed for ${subscriptionId}: ${error instanceof Error ? error.message : "Unknown error"}`,
        );
        // Don't throw - feature sync failure should not fail webhook
      }

      // Send WebSocket to refresh frontend after feature sync
      if (featureSyncCompanyId) {
        try {
          await this.webSocketService.sendMessageToCompany(featureSyncCompanyId, "company:subscription_updated", {
            type: "company:subscription_updated",
            companyId: featureSyncCompanyId,
          });
        } catch (error) {
          this.logger.error(
            `WebSocket notification failed for company ${featureSyncCompanyId}: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
          // Don't throw - WebSocket failure should not fail webhook
        }

        // Clear any pending deletion schedule (user resubscribed)
        try {
          const company = await this.companyRepository.findByCompanyId({ companyId: featureSyncCompanyId });
          if (company?.scheduledDeletionAt) {
            await this.companyRepository.clearDeletionSchedule({ companyId: featureSyncCompanyId });
            this.logger.log(`Cleared deletion schedule for company ${featureSyncCompanyId} (payment received)`);
          }
        } catch (error) {
          this.logger.error(
            `Failed to clear deletion schedule for ${featureSyncCompanyId}: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
          // Don't throw - deletion schedule clear failure should not fail webhook
        }

        // Complete referral if handler is provided (non-blocking)
        // Only for paid invoices - skip $0 trial/free invoices
        if (this.referralCompletionHandler && invoice.amount_paid > 0) {
          try {
            await this.referralCompletionHandler.completeReferralOnPayment({
              referredCompanyId: featureSyncCompanyId,
            });
          } catch (error) {
            this.logger.error(
              `Referral completion failed for company ${featureSyncCompanyId}: ${error instanceof Error ? error.message : "Unknown error"}`,
            );
            // Don't throw - referral failure should not fail webhook processing
          }
        }
      }

      // Send payment success notifications (non-blocking)
      // Skip for $0 invoices (trials, free tiers)
      if (invoice.amount_paid > 0) {
        try {
          await this.notificationService.sendPaymentSuccessToCompanyAdmins({
            stripeCustomerId,
            stripeInvoiceId: invoice.id,
            amount: invoice.amount_paid / 100, // Convert cents to dollars
            currency: invoice.currency,
            isOneTimePurchase: false,
          });
          await this.notificationService.sendPaymentSuccessToPlatformAdmins({
            stripeCustomerId,
            stripeInvoiceId: invoice.id,
            amount: invoice.amount_paid / 100,
            currency: invoice.currency,
            isOneTimePurchase: false,
          });
        } catch (error) {
          this.logger.error(
            `Failed to send payment success notifications for invoice ${invoice.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
          // Don't throw - notification failure should not fail webhook processing
        }
      }
    }
  }

  private async handleCustomerEvent(
    eventType: string,
    customer: Stripe.Customer | Stripe.DeletedCustomer,
  ): Promise<void> {
    if (eventType === "customer.deleted") {
      this.logger.warn(`Customer ${customer.id} was deleted in Stripe`);

      // Cancel all active subscriptions for this customer
      const canceledCount = await this.subscriptionRepository.cancelAllByStripeCustomerId({
        stripeCustomerId: customer.id,
      });

      this.logger.log(`Canceled ${canceledCount} subscription(s) for deleted customer ${customer.id}`);

      // Note: We keep the BillingCustomer record for historical/accounting purposes
      // The customer record remains in the database with all their billing history
    }

    if (eventType === "customer.updated" && "email" in customer) {
      await this.stripeCustomerRepository.updateByStripeCustomerId({
        stripeCustomerId: customer.id,
        email: customer.email || undefined,
        name: customer.name || undefined,
      });
    }
  }

  private async handlePaymentIntentEvent(eventType: string, paymentIntent: Stripe.PaymentIntent): Promise<void> {
    if (eventType === "payment_intent.succeeded") {
      // Check if this is a one-time purchase by checking metadata
      const metadata = paymentIntent.metadata || {};

      if (metadata.type === "one_time_purchase") {
        // Update the local subscription record from "incomplete" to "active"
        const existingSubscription = await this.subscriptionRepository.findByStripeSubscriptionId({
          stripeSubscriptionId: paymentIntent.id,
        });

        if (existingSubscription && existingSubscription.status === "incomplete") {
          await this.subscriptionRepository.updateByStripeSubscriptionId({
            stripeSubscriptionId: paymentIntent.id,
            status: "active",
          });
          this.logger.debug(`One-time purchase ${paymentIntent.id} marked as active`);
        }

        // Allocate extra tokens (non-blocking - failures don't fail webhook)
        try {
          const result = await this.tokenAllocationService.allocateExtraTokensOnOneTimePurchase({
            paymentIntentId: paymentIntent.id,
          });
          if (result.success) {
            this.logger.debug(
              `Extra token allocation successful for one-time purchase ${paymentIntent.id}: ${result.tokensAllocated} tokens added`,
            );
          } else {
            this.logger.warn(
              `Extra token allocation skipped for one-time purchase ${paymentIntent.id}: ${result.reason}`,
            );
          }
        } catch (error) {
          this.logger.error(
            `Extra token allocation failed for one-time purchase ${paymentIntent.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
          // Don't throw - token allocation failure should not fail webhook processing
        }

        // Send payment success notifications (non-blocking)
        const stripeCustomerId =
          typeof paymentIntent.customer === "string" ? paymentIntent.customer : paymentIntent.customer?.id;

        if (stripeCustomerId) {
          try {
            await this.notificationService.sendPaymentSuccessToCompanyAdmins({
              stripeCustomerId,
              stripePaymentIntentId: paymentIntent.id,
              amount: paymentIntent.amount / 100, // Convert cents to dollars
              currency: paymentIntent.currency,
              isOneTimePurchase: true,
            });
            await this.notificationService.sendPaymentSuccessToPlatformAdmins({
              stripeCustomerId,
              stripePaymentIntentId: paymentIntent.id,
              amount: paymentIntent.amount / 100,
              currency: paymentIntent.currency,
              isOneTimePurchase: true,
            });
          } catch (error) {
            this.logger.error(
              `Failed to send payment success notifications for payment intent ${paymentIntent.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
            );
            // Don't throw - notification failure should not fail webhook processing
          }
        }

        return;
      }

      // Regular subscription payment flow
      // When payment succeeds, sync any related subscription to update its status
      // PaymentIntent metadata or invoice relationship can tell us which subscription
      const paymentIntentData = paymentIntent as unknown as Record<string, unknown>;
      const invoiceId =
        typeof paymentIntentData.invoice === "string"
          ? paymentIntentData.invoice
          : (paymentIntentData.invoice as { id?: string })?.id;

      if (invoiceId) {
        // Fetch the invoice from Stripe to get the subscription ID
        try {
          const stripe = this.stripeService.getClient();
          const stripeInvoice = await stripe.invoices.retrieve(invoiceId);
          // In Stripe v20, subscription is nested under parent.subscription_details
          const subscriptionDetails = stripeInvoice.parent?.subscription_details;
          if (subscriptionDetails?.subscription) {
            const subscriptionId =
              typeof subscriptionDetails.subscription === "string"
                ? subscriptionDetails.subscription
                : subscriptionDetails.subscription.id;

            this.logger.debug(`Payment succeeded for subscription ${subscriptionId} - syncing from Stripe`);
            await this.subscriptionService.syncSubscriptionFromStripe({
              stripeSubscriptionId: subscriptionId,
            });
          }
        } catch (error) {
          this.logger.warn(
            `Failed to fetch invoice ${invoiceId} from Stripe: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
        }
      }
      return;
    }

    if (eventType === "payment_intent.payment_failed") {
      this.logger.warn(`Payment intent ${paymentIntent.id} failed: ${paymentIntent.last_payment_error?.message}`);

      const stripeCustomerId =
        typeof paymentIntent.customer === "string" ? paymentIntent.customer : paymentIntent.customer?.id;

      if (!stripeCustomerId) {
        this.logger.warn(`Payment intent ${paymentIntent.id} has no customer ID - skipping notification`);
        return;
      }

      // With grace on, a subscription payment's failure is emailed once from invoice.payment_failed;
      // only one-time purchases are emailed from here
      if (this.config.failedCardGrace && paymentIntent.metadata?.type !== "one_time_purchase") {
        this.logger.debug(
          `Payment intent ${paymentIntent.id} is not a one-time purchase - failure email comes from the invoice`,
        );
        return;
      }

      // Note: PaymentIntent doesn't directly expose invoice ID in all cases
      // We'll send a generic payment failure notification
      try {
        await this.notificationService.sendPaymentFailedEmail({
          stripeCustomerId,
          stripePaymentIntentId: paymentIntent.id,
          amount: paymentIntent.amount / 100, // Convert cents to dollars
          currency: paymentIntent.currency,
          errorMessage: paymentIntent.last_payment_error?.message,
        });
      } catch (error) {
        this.logger.error(
          `Failed to send payment failure notification for payment intent ${paymentIntent.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
        );
      }
    }
  }
}
