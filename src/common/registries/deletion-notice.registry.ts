export interface UserDeletionNotice {
  userId: string;
}

export interface CompanyDeletionNotice {
  companyId: string;
}

/**
 * Functions the library calls, and waits for, before it deletes a user or a company. A package
 * registers one to remove what it holds for them.
 *
 * The contract a registered function must keep:
 *
 * 1. It is awaited before anything is deleted. A throw refuses the deletion and reaches the
 *    caller: throw an `HttpException` to tell the user why. In a queued job a throw fails the job.
 * 2. **It must be idempotent.** The request and the job that follows it both call it, and wipe
 *    jobs retry.
 * 3. It runs outside the delete's transaction: if the deletion then fails, what the function did
 *    stays done. Functions run in registration order, so one that ran before a later one refused
 *    has already acted.
 * 4. It sets its own request context. The CLS company is the caller's, which for a platform
 *    administrator is not the company being deleted, and in a job there may be no user.
 * 5. Deleting a user is global: the notice names no company, and the function handles every
 *    company of the user. The deletion can be a soft delete that is undone later; what the
 *    function removed does not come back.
 *
 * Registering a name again replaces its function.
 *
 * NOT @Injectable: one instance per process, like `entityTenancyRegistry`.
 */
export class DeletionNoticeRegistry {
  private readonly userFunctions = new Map<string, (params: UserDeletionNotice) => Promise<void>>();
  private readonly companyFunctions = new Map<string, (params: CompanyDeletionNotice) => Promise<void>>();

  beforeUserDeletion(name: string, fn: (params: UserDeletionNotice) => Promise<void>): void {
    this.userFunctions.set(name, fn);
  }

  beforeCompanyDeletion(name: string, fn: (params: CompanyDeletionNotice) => Promise<void>): void {
    this.companyFunctions.set(name, fn);
  }

  async notifyUserDeletion(params: UserDeletionNotice): Promise<void> {
    for (const fn of [...this.userFunctions.values()]) await fn(params);
  }

  async notifyCompanyDeletion(params: CompanyDeletionNotice): Promise<void> {
    for (const fn of [...this.companyFunctions.values()]) await fn(params);
  }

  /** False when nobody listens: the library then skips the reachability read. */
  hasUserDeletion(): boolean {
    return this.userFunctions.size > 0;
  }

  /** Test helper: removes every function. */
  clear(): void {
    this.userFunctions.clear();
    this.companyFunctions.clear();
  }
}

export const deletionNoticeRegistry = new DeletionNoticeRegistry();
