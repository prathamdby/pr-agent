import { createFileRoute } from "@tanstack/react-router";
import {
  DeferredAlternatives,
  DeferredCapabilities,
  DeferredCta,
  DeferredExamples,
  DeferredFaq,
  DeferredFeatures,
  DeferredPricing,
  DeferredProviders,
  DeferredUsage,
} from "@/components/deferred-sections";
import { Footer } from "@/components/footer";
import { Header } from "@/components/header";
import { Hero } from "@/components/hero";
import { JsonLd } from "@/components/json-ld";

export const Route = createFileRoute("/")({
  component: Home,
});

function Home() {
  return (
    <>
      <JsonLd />
      <Header edgeBase="wash" />
      <main id="main-content">
        <Hero />
        <DeferredProviders />
        <DeferredFeatures />
        <DeferredExamples />
        <DeferredCapabilities />
        <DeferredPricing />
        <DeferredAlternatives />
        <DeferredFaq />
        <DeferredUsage />
        <DeferredCta />
      </main>
      <Footer continuesSky />
    </>
  );
}
