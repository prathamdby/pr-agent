import { Suspense } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Alternatives } from "@/components/alternatives";
import { Capabilities } from "@/components/capabilities";
import { CtaBanner } from "@/components/cta-banner";
import { Faq } from "@/components/faq";
import { Features } from "@/components/features";
import { Footer } from "@/components/footer";
import { Header } from "@/components/header";
import { Hero } from "@/components/hero";
import { JsonLd } from "@/components/json-ld";
import { Pricing } from "@/components/pricing";
import { Providers } from "@/components/providers";
import { Quickstart } from "@/components/quickstart";
import { UseCases } from "@/components/use-cases";
import { alternativesQuery } from "@/lib/queries";
import { capabilitiesQuery } from "@/lib/queries";
import { faqQuery } from "@/lib/queries";
import { featuresQuery } from "@/lib/queries";
import { heroQuery } from "@/lib/queries";
import { pricingQuery } from "@/lib/queries";
import { providersQuery } from "@/lib/queries";
import { usageQuery } from "@/lib/queries";

export const Route = createFileRoute("/")({
  loader: async ({ context }) => {
    await Promise.all([
      context.queryClient.query(heroQuery),
      context.queryClient.query(providersQuery),
      context.queryClient.query(featuresQuery),
      context.queryClient.query(capabilitiesQuery),
      context.queryClient.query(pricingQuery),
      context.queryClient.query(alternativesQuery),
      context.queryClient.query(faqQuery),
      context.queryClient.query(usageQuery),
    ]);
  },
  component: Home,
});

function Home() {
  return (
    <>
      <JsonLd />
      <Header edgeBase="wash" />
      <main id="main-content">
        <Hero />
        <Suspense fallback={null}>
          <Providers />
        </Suspense>
        <Suspense fallback={null}>
          <Features />
        </Suspense>
        <Suspense fallback={null}>
          <UseCases />
        </Suspense>
        <Suspense fallback={null}>
          <Capabilities />
        </Suspense>
        <Suspense fallback={null}>
          <Pricing />
        </Suspense>
        <Suspense fallback={null}>
          <Alternatives />
        </Suspense>
        <Suspense fallback={null}>
          <Faq />
        </Suspense>
        <Suspense fallback={null}>
          <Quickstart />
        </Suspense>
        <Suspense fallback={null}>
          <CtaBanner />
        </Suspense>
      </main>
      <Footer continuesSky />
    </>
  );
}
