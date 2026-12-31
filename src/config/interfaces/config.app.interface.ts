export interface ConfigAppInterface {
  url: string;
  /** A single-tenant deployment: its company administrators may change the company's features. */
  privateInstallation: boolean;
}
