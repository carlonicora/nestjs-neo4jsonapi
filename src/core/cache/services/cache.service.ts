import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Redis } from "ioredis";
import { redactStorageUrl } from "../../../common/helpers/storage-log";
import { BaseConfigInterface, ConfigCacheInterface, ConfigRedisInterface } from "../../../config/interfaces";
import { JsonApiDocument, JsonApiResourceObject } from "../../jsonapi/interfaces/jsonapi.document.interface";
import { AppLoggingService } from "../../logging/services/logging.service";

@Injectable()
export class CacheService implements OnModuleDestroy {
  private redis: Redis;

  /**
   * Both key spaces are namespaced with `redis.queue` (REDIS_QUEUE), the same
   * per-project namespace BullMQ already uses as its `prefix`
   * (core/queue/queue.module.ts). Without it these keys were bare
   * `api_cache:` / `element:` — global to the Redis INSTANCE — so two stacks
   * sharing one Redis (a dev and an e2e stack of the same app, or two
   * deployments) would read each other's cached responses whenever a user id
   * collided, which for a seeded e2e stack is by construction. Worse, the
   * pattern-based invalidators below call `redis.keys("element:*")` and
   * `keys("api_cache:*")`: unprefixed, one stack's invalidation would delete
   * another's entries.
   *
   * Falls back to the bare prefixes when no queue namespace is configured, so
   * an app that never set REDIS_QUEUE keeps its existing key layout.
   */
  private readonly CACHE_KEY_PREFIX: string;
  private readonly ELEMENT_KEY_PREFIX: string;
  /**
   * `<namespace>list_type:<type>`: the cached LIST responses whose primary type is `<type>`, empty
   * ones included. The element keys index a response only by the records it contains, so an empty
   * list (or one that does not yet hold a record) was never reached by `invalidateByType`.
   */
  private readonly LIST_TYPE_KEY_PREFIX: string;

  constructor(
    private readonly logger: AppLoggingService,
    private readonly configService: ConfigService<BaseConfigInterface>,
  ) {
    const redisConfig = this.configService.get<ConfigRedisInterface>("redis");

    const namespace = redisConfig?.queue ? `${redisConfig.queue}:` : "";
    this.CACHE_KEY_PREFIX = `${namespace}api_cache:`;
    this.ELEMENT_KEY_PREFIX = `${namespace}element:`;
    this.LIST_TYPE_KEY_PREFIX = `${namespace}list_type:`;

    this.redis = new Redis({
      host: redisConfig.host,
      port: redisConfig.port,
      username: redisConfig.username,
      password: redisConfig.password,
    });
  }

  private get cacheConfig(): ConfigCacheInterface {
    return this.configService.get<ConfigCacheInterface>("cache");
  }

  /**
   * Builds `<prefix><userId>:<method>:<url>:<hash>`. The language is part of
   * the hashed part because a response depends on it (localised fields): the
   * same user's English and Italian reads of one URL must not share an entry.
   * It sits in the hash, not the prefix, so `deleteUserCache`'s
   * `<prefix><userId>:*` pattern and the element tracking keep matching.
   */
  generateCacheKey(userId: string, method: string, url: string, query?: any, body?: any, language?: string): string {
    const baseKey = `${this.CACHE_KEY_PREFIX}${userId}:${method}:${url}`;

    const paramsHash = this.hashObject({ query, body, language });
    return `${baseKey}:${paramsHash}`;
  }

  async get(cacheKey: string): Promise<any | null> {
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
      return null;
    } catch (error) {
      this.logger.error(`Error getting cache for key ${redactStorageUrl(cacheKey)}:`, error);
      return null;
    }
  }

  /**
   * `listType`: the primary type of a cached list response (the endpoint the list is served from).
   * When given and `data` is a JSON:API list, the entry is also indexed under that type, so
   * `invalidateByType(listType)` clears it even when the list is empty.
   */
  async set(cacheKey: string, data: any, ttl: number = this.cacheConfig.defaultTtl, listType?: string): Promise<void> {
    try {
      await this.redis.setex(cacheKey, ttl, JSON.stringify(data));

      await this.trackJsonApiElements(cacheKey, data, ttl);
      await this.trackListType(cacheKey, data, ttl, listType);
    } catch (error) {
      this.logger.error(`Error setting cache for key ${redactStorageUrl(cacheKey)}:`, error);
    }
  }

  private async trackJsonApiElements(cacheKey: string, data: any, ttl: number): Promise<void> {
    if (!this.isJsonApiResponse(data)) {
      return;
    }

    const elements = this.extractJsonApiElements(data as JsonApiDocument);
    const pipeline = this.redis.pipeline();

    for (const element of elements) {
      const elementKey = `${this.ELEMENT_KEY_PREFIX}${element.type}:${element.id}`;

      pipeline.sadd(elementKey, cacheKey);

      pipeline.expire(elementKey, ttl + 300);
    }

    await pipeline.exec();
  }

  private async trackListType(cacheKey: string, data: any, ttl: number, listType?: string): Promise<void> {
    if (!listType || !this.isJsonApiResponse(data) || !Array.isArray(data.data)) return;

    const listTypeKey = `${this.LIST_TYPE_KEY_PREFIX}${listType}`;
    await this.redis
      .pipeline()
      .sadd(listTypeKey, cacheKey)
      .expire(listTypeKey, ttl + 300)
      .exec();
  }

  private isJsonApiResponse(data: any): boolean {
    return (
      data &&
      typeof data === "object" &&
      data.data !== undefined &&
      (Array.isArray(data.data) || (typeof data.data === "object" && data.data.type && data.data.id))
    );
  }

  private extractJsonApiElements(response: JsonApiDocument): JsonApiResourceObject[] {
    const elements: JsonApiResourceObject[] = [];

    if (Array.isArray(response.data)) {
      elements.push(...response.data);
    } else if (response.data && response.data.type && response.data.id) {
      elements.push(response.data);
    }

    if (response.included && Array.isArray(response.included)) {
      elements.push(...response.included);
    }

    return elements.filter((element) => element.type && element.id);
  }

  async delete(cacheKey: string): Promise<void> {
    try {
      await this.redis.del(cacheKey);

      await this.removeFromElementTracking(cacheKey);
    } catch (error) {
      this.logger.error(`Error deleting cache for key ${redactStorageUrl(cacheKey)}:`, error);
    }
  }

  async deleteUserCache(userId: string): Promise<void> {
    try {
      const pattern = `${this.CACHE_KEY_PREFIX}${userId}:*`;
      const keys = await this.redis.keys(pattern);
      if (keys.length > 0) {
        await this.redis.del(...keys);
      }
    } catch (error) {
      this.logger.error(`Error deleting user cache for ${userId}:`, error);
    }
  }

  async deleteByPattern(pattern: string): Promise<void> {
    try {
      const keys = await this.redis.keys(pattern);
      if (keys.length > 0) {
        await this.redis.del(...keys);
      }
    } catch (error) {
      this.logger.error(`Error deleting cache by pattern ${pattern}:`, error);
    }
  }

  async invalidateByElement(type: string, id: string): Promise<void> {
    try {
      const elementKey = `${this.ELEMENT_KEY_PREFIX}${type}:${id}`;

      const cacheKeys = await this.redis.smembers(elementKey);

      if (cacheKeys.length === 0) {
        return;
      }

      const pipeline = this.redis.pipeline();

      for (const cacheKey of cacheKeys) {
        pipeline.del(cacheKey);
      }

      pipeline.del(elementKey);

      await pipeline.exec();
    } catch (error) {
      this.logger.error(`Error invalidating cache for element ${type}:${id}:`, error);
    }
  }

  async invalidateByElements(elements: Array<{ type: string; id: string }>): Promise<void> {
    const promises = elements.map((element) => this.invalidateByElement(element.type, element.id));
    await Promise.all(promises);
  }

  async invalidateByType(type: string): Promise<void> {
    try {
      const elementKeys = await this.redis.keys(`${this.ELEMENT_KEY_PREFIX}${type}:*`);
      const listTypeKey = `${this.LIST_TYPE_KEY_PREFIX}${type}`;

      const allCacheKeys = new Set<string>(await this.redis.smembers(listTypeKey));

      for (const elementKey of elementKeys) {
        const cacheKeys = await this.redis.smembers(elementKey);
        cacheKeys.forEach((key) => allCacheKeys.add(key));
      }

      if (allCacheKeys.size === 0) {
        return;
      }

      const pipeline = this.redis.pipeline();

      for (const cacheKey of allCacheKeys) {
        pipeline.del(cacheKey);
      }

      for (const elementKey of elementKeys) {
        pipeline.del(elementKey);
      }

      pipeline.del(listTypeKey);

      await pipeline.exec();
    } catch (error) {
      this.logger.error(`Error invalidating cache for type ${type}:`, error);
    }
  }

  private async removeFromElementTracking(cacheKey: string): Promise<void> {
    try {
      const elementKeys = await this.redis.keys(`${this.ELEMENT_KEY_PREFIX}*`);

      const pipeline = this.redis.pipeline();
      for (const elementKey of elementKeys) {
        pipeline.srem(elementKey, cacheKey);
      }

      await pipeline.exec();
    } catch (error) {
      this.logger.error(`Error removing cache key ${redactStorageUrl(cacheKey)} from element tracking:`, error);
    }
  }

  async getCacheKeysForElement(type: string, id: string): Promise<string[]> {
    try {
      const elementKey = `${this.ELEMENT_KEY_PREFIX}${type}:${id}`;
      return await this.redis.smembers(elementKey);
    } catch (error) {
      this.logger.error(`Error getting cache keys for element ${type}:${id}:`, error);
      return [];
    }
  }

  async getAllTrackedElements(): Promise<string[]> {
    try {
      const elementKeys = await this.redis.keys(`${this.ELEMENT_KEY_PREFIX}*`);
      return elementKeys.map((key) => key.replace(this.ELEMENT_KEY_PREFIX, ""));
    } catch (error) {
      this.logger.error(`Error getting all tracked elements:`, error);
      return [];
    }
  }

  async clearAll(): Promise<void> {
    try {
      const cacheKeys = await this.redis.keys(`${this.CACHE_KEY_PREFIX}*`);

      const elementKeys = await this.redis.keys(`${this.ELEMENT_KEY_PREFIX}*`);

      const listTypeKeys = await this.redis.keys(`${this.LIST_TYPE_KEY_PREFIX}*`);

      const allKeys = [...cacheKeys, ...elementKeys, ...listTypeKeys];

      if (allKeys.length > 0) {
        await this.redis.del(...allKeys);
      }
    } catch (error) {
      this.logger.error(`Error clearing all cache:`, error);
    }
  }

  shouldCache(method: string, url: string): boolean {
    if (!this.cacheConfig.enabled) {
      return false;
    }

    if (method !== "GET") {
      return false;
    }

    const shouldSkip = this.cacheConfig.skipPatterns?.some((pattern) => url.includes(pattern));
    if (shouldSkip) {
      return false;
    }

    return true;
  }

  private hashObject(obj: any): string {
    if (!obj || Object.keys(obj).length === 0) {
      return "empty";
    }

    const sortObjectKeys = (o: unknown): unknown => {
      if (o === null || typeof o !== "object") return o;
      if (Array.isArray(o)) return o.map(sortObjectKeys);
      return Object.keys(o as Record<string, unknown>)
        .sort()
        .reduce((result: Record<string, unknown>, key) => {
          result[key] = sortObjectKeys((o as Record<string, unknown>)[key]);
          return result;
        }, {});
    };

    const str = JSON.stringify(sortObjectKeys(obj));
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return Math.abs(hash).toString(36);
  }

  getRedisClient(): Redis {
    return this.redis;
  }

  async onModuleDestroy() {
    try {
      await this.redis.quit();
    } catch (error) {
      console.error("Error closing Redis connection:", error);
      this.redis.disconnect();
    }
  }
}
