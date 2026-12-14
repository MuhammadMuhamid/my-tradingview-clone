import { binanceSpotAdapter } from "./binanceSpotAdapter";
import { officialSpotAdapters } from "./officialSpotAdapters";
import { officialDerivativeAdapters } from "./officialDerivativeAdapters";
import { ProviderRegistry } from "./registry";
import { alpacaUsEquityAdapter } from "./alpacaEquitiesAdapter";
import { officialTraditionalAdapters } from "./officialTraditionalAdapters";
import { configuredOandaPracticeAdapter } from "./oandaV20";

export const providerRegistry = new ProviderRegistry();
providerRegistry.register(binanceSpotAdapter);
for (const adapter of officialSpotAdapters) providerRegistry.register(adapter);
for (const adapter of officialDerivativeAdapters) providerRegistry.register(adapter);
providerRegistry.register(alpacaUsEquityAdapter);
// OANDA practice history/pricing when its two env names are set; the stub otherwise.
for (const adapter of officialTraditionalAdapters) providerRegistry.register(configuredOandaPracticeAdapter(adapter));
