import { JsonApiServiceInterface } from "./jsonapi.service.interface";

export type transformFunction<T> = (data: T) => any;

export interface JsonApiDataInterface {
  type: string;
  id: string | transformFunction<any>;
  attributes: {
    [key: string]: any;
  };
  meta?: {
    [key: string]: any;
  };
  /**
   * Attribute or meta name -> module id, for descriptor fields marked `restrictedTo`.
   * JsonApiService leaves such a value out when the user may not Read the module.
   */
  restrictedAttributes?: Record<string, string>;
  links?: {
    self: transformFunction<any>;
  };
  relationships?: {
    [key: string]: {
      resourceIdentifier?: {
        type: string;
        id: string | transformFunction<any>;
      };
      data?: JsonApiServiceInterface;
      forceSingle?: boolean;
      excluded?: boolean;
      name?: string;
      links?: {
        related?: transformFunction<any>;
      };
      meta?: {
        [key: string]: string | transformFunction<any>;
      };
    };
  };
}
