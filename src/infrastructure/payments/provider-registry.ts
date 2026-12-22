import { env } from "../../config/environment.js";
import { MockPaymentProvider } from "./mock-provider.js";
import type {
  PaymentProvider,
  PaymentProviderName,
} from "./payment-provider.js";
import { RazorpayProvider } from "./razorpay-provider.js";

const instances = new Map<PaymentProviderName, PaymentProvider>();

/**
 * The adapter for new payments, or for the one a payment was made with: a
 * refund goes back the way the money came, even after a change of provider.
 */
export function getPaymentProvider(
  name: string = env.PAYMENT_PROVIDER,
): PaymentProvider {
  if (name !== "mock" && name !== "razorpay") {
    throw new Error(`Unknown payment provider: ${name}`);
  }
  let provider = instances.get(name);
  if (!provider) {
    provider =
      name === "mock" ? new MockPaymentProvider() : RazorpayProvider.fromEnv();
    instances.set(name, provider);
  }
  return provider;
}

/** Test seam: replace an adapter, or restore it with null. */
export function setPaymentProvider(
  name: PaymentProviderName,
  provider: PaymentProvider | null,
): void {
  if (provider) instances.set(name, provider);
  else instances.delete(name);
}
