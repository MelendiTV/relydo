import type { NextConfig } from "next";

// A production deployment must not silently switch the payment processor to live mode.
if (process.env.VERCEL_ENV === "production" && !process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) {
  throw new Error("Stripe Sandbox configuration required.");
}

const nextConfig: NextConfig = {
  /* config options here */
};

export default nextConfig;
