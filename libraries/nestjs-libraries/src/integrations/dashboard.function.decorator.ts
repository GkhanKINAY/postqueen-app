import 'reflect-metadata';
import type { CreditPricing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';

export interface DashboardFunctionOptions {
  /**
   * What one call costs, in hundredths of a credit, on the organization's
   * price list. For a method that spends PostQueen's money (a model call)
   * rather than the connected account's. Unset, the call is free.
   */
  creditCost?: (creditPricing: CreditPricing) => number;
}

// Lets the dashboard run a provider method by name (POST
// /third-party/function/:id/:name, and POST /integrations/function for a
// channel's lookups): only a method marked with this, or a channel's @Tool,
// may be run that way. Kept per method name so an override in a subclass
// stays callable. `creditCost` is read by the third-party route; a channel's
// lookup is priced by its provider's own `creditCost`.
export function DashboardFunction(options: DashboardFunctionOptions = {}) {
  return function (target: any, propertyKey: string | symbol) {
    Reflect.defineMetadata(
      'custom:dashboard_function',
      options,
      target,
      propertyKey
    );
  };
}

/** The options a method was marked with, or undefined when it was not. */
export const getDashboardFunction = (
  instance: object | undefined,
  methodName: string
): DashboardFunctionOptions | undefined =>
  instance &&
  typeof (instance as Record<string, unknown>)[methodName] === 'function'
    ? Reflect.getMetadata(
        'custom:dashboard_function',
        Object.getPrototypeOf(instance),
        methodName
      )
    : undefined;
