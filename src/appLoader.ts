import { ServiceLoader } from './serviceLoader.js'
import type { LoadOptions, ServiceLoaderOptions } from './serviceLoader.js'

/** Per-service defaults for `key`, `maxBatchSize`, and `cacheParamsFn`. */
export type ServiceConfig = LoadOptions

export interface AppLoaderOptions extends ServiceConfig {
  /** Feathers application used to resolve service paths. */
  app: ServiceLoaderOptions['app']
  /** Overrides by service path. Unspecified settings inherit the app defaults. */
  services?: Record<string, ServiceConfig>
}

// Match Feathers service paths, including the root service.
const servicePath = (name: string) => name.replace(/^\/+|\/+$/g, '') || '/'

/**
 * Create one instance per request or job and pass it to nested service calls.
 * Each service gets its own cache on first use.
 *
 * @example
 * const loader = new AppLoader({ app })
 * const authors = await loader.service('users').load([7, 3, 7], params)
 */
export class AppLoader {
  options: ServiceConfig & {
    app: ServiceLoaderOptions['app']
    services: Record<string, ServiceConfig>
    loaders: Map<string, ServiceLoader>
  }

  constructor({ app, services, key, maxBatchSize, cacheParamsFn }: AppLoaderOptions) {
    const configs: Record<string, ServiceConfig> = Object.create(null)
    if (services) {
      for (const [name, config] of Object.entries(services)) {
        configs[servicePath(name)] = config
      }
    }
    this.options = { app, services: configs, key, maxBatchSize, cacheParamsFn, loaders: new Map() }
  }

  /** Return the same loader for equivalent paths such as `users` and `/users/`. */
  service(name: string): ServiceLoader {
    const serviceName = servicePath(name)
    const { app, services, key, maxBatchSize, cacheParamsFn, loaders } = this.options
    const cachedLoader = loaders.get(serviceName)
    if (cachedLoader) {
      return cachedLoader
    }
    const config = services[serviceName]
    const loader = new ServiceLoader({
      app,
      serviceName,
      key: config?.key ?? key,
      maxBatchSize: config?.maxBatchSize === undefined ? maxBatchSize : config.maxBatchSize,
      cacheParamsFn: config?.cacheParamsFn ?? cacheParamsFn
    })
    loaders.set(serviceName, loader)
    return loader
  }

  /** Clear all service caches synchronously. Existing service handles stay usable. */
  clear(): this {
    const { loaders } = this.options
    loaders.forEach((loader) => loader.clear())
    return this
  }
}
