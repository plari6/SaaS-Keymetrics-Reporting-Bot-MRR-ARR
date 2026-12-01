// Zod schemas for the Stripe objects this tool reads. They are loose on purpose: unknown fields are kept,
// and both pre-2025 and 2025+ ("basil"/"clover") API shapes are accepted, so a Stripe API upgrade on the
// client's account never breaks the report.
import { z } from 'zod';

const ts = z.number().int().nullable().optional();
const str = z.string().nullable().optional();

export const RecurringSchema = z.looseObject({
  interval: z.enum(['day', 'week', 'month', 'year']),
  interval_count: z.number().int().positive().nullable().optional(),
  usage_type: z.enum(['licensed', 'metered']).nullable().optional(),
});

export const TierSchema = z.looseObject({
  up_to: z.number().nullable().optional(),
  unit_amount: z.number().nullable().optional(),
  unit_amount_decimal: str,
  flat_amount: z.number().nullable().optional(),
  flat_amount_decimal: str,
});

export const ProductRefSchema = z.union([z.string(), z.looseObject({ id: z.string(), name: str })]);

export const PriceSchema = z.looseObject({
  id: z.string(),
  nickname: str,
  lookup_key: str,
  product: ProductRefSchema.nullable().optional(),
  currency: z.string(),
  unit_amount: z.number().nullable().optional(),
  unit_amount_decimal: str,
  billing_scheme: z.enum(['per_unit', 'tiered']).nullable().optional(),
  tiers_mode: z.enum(['graduated', 'volume']).nullable().optional(),
  tiers: z.array(TierSchema).nullable().optional(),
  recurring: RecurringSchema.nullable().optional(),
});
export type StripePrice = z.infer<typeof PriceSchema>;

/** Legacy `plan` object (still sent next to `price` by many accounts). */
export const PlanSchema = z.looseObject({
  id: z.string(),
  nickname: str,
  product: ProductRefSchema.nullable().optional(),
  currency: z.string(),
  amount: z.number().nullable().optional(),
  amount_decimal: str,
  billing_scheme: z.enum(['per_unit', 'tiered']).nullable().optional(),
  tiers_mode: z.enum(['graduated', 'volume']).nullable().optional(),
  tiers: z.array(TierSchema).nullable().optional(),
  interval: z.enum(['day', 'week', 'month', 'year']),
  interval_count: z.number().int().positive().nullable().optional(),
  usage_type: z.enum(['licensed', 'metered']).nullable().optional(),
});
export type StripePlan = z.infer<typeof PlanSchema>;

export const CouponSchema = z.looseObject({
  id: z.string(),
  percent_off: z.number().nullable().optional(),
  amount_off: z.number().nullable().optional(),
  currency: str,
  duration: z.enum(['once', 'repeating', 'forever']),
  duration_in_months: z.number().nullable().optional(),
  name: str,
});
export type StripeCoupon = z.infer<typeof CouponSchema>;

const CouponRefSchema = z.union([z.string(), CouponSchema]);

export const DiscountSchema = z.looseObject({
  id: z.string().optional(),
  coupon: CouponRefSchema.nullable().optional(), // before 2025-09 API
  source: z.looseObject({ coupon: CouponRefSchema.nullable().optional() }).nullable().optional(), // 2025-09+
  start: ts,
  end: ts,
});
export type StripeDiscount = z.infer<typeof DiscountSchema>;

export const CustomerSchema = z.looseObject({
  id: z.string(),
  name: str,
  email: str,
  deleted: z.boolean().optional(),
  address: z.looseObject({ country: str }).nullable().optional(),
  metadata: z.record(z.string(), z.string()).nullable().optional(),
});
export type StripeCustomer = z.infer<typeof CustomerSchema>;

export const SubscriptionItemSchema = z.looseObject({
  id: z.string(),
  price: PriceSchema.nullable().optional(),
  plan: PlanSchema.nullable().optional(),
  quantity: z.number().nullable().optional(),
  current_period_start: ts, // 2025+ API moved periods onto items
  current_period_end: ts,
});
export type StripeSubscriptionItem = z.infer<typeof SubscriptionItemSchema>;

export const SubscriptionStatusSchema = z.enum([
  'active', 'past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'trialing', 'paused',
]);
export type SubscriptionStatus = z.infer<typeof SubscriptionStatusSchema>;

export const SubscriptionSchema = z.looseObject({
  id: z.string(),
  object: z.literal('subscription').optional(),
  customer: z.union([z.string(), CustomerSchema]),
  status: SubscriptionStatusSchema,
  currency: z.string().optional(),
  created: z.number().int(),
  start_date: ts,
  trial_start: ts,
  trial_end: ts,
  ended_at: ts,
  canceled_at: ts,
  cancel_at: ts,
  cancel_at_period_end: z.boolean().nullable().optional(),
  current_period_start: ts, // before 2025 API
  current_period_end: ts,
  livemode: z.boolean().optional(),
  items: z.looseObject({ data: z.array(SubscriptionItemSchema) }),
  discount: DiscountSchema.nullable().optional(),
  discounts: z.array(z.union([z.string(), DiscountSchema])).nullable().optional(),
  cancellation_details: z
    .looseObject({ reason: str, feedback: str, comment: str })
    .nullable()
    .optional(),
  metadata: z.record(z.string(), z.string()).nullable().optional(),
});
export type StripeSubscription = z.infer<typeof SubscriptionSchema>;

export const InvoiceLineSchema = z.looseObject({
  id: z.string(),
  amount: z.number(),
  amount_excluding_tax: z.number().nullable().optional(),
  currency: z.string().optional(),
  description: str,
  quantity: z.number().nullable().optional(),
  type: str, // before 2025: "subscription" | "invoiceitem"
  proration: z.boolean().nullable().optional(),
  subscription: z.union([z.string(), z.looseObject({ id: z.string() })]).nullable().optional(),
  period: z.looseObject({ start: z.number().int(), end: z.number().int() }).nullable().optional(),
  price: PriceSchema.nullable().optional(),
  plan: PlanSchema.nullable().optional(),
  discount_amounts: z.array(z.looseObject({ amount: z.number() })).nullable().optional(),
  parent: z
    .looseObject({
      type: str,
      subscription_item_details: z
        .looseObject({ proration: z.boolean().nullable().optional(), subscription: str })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  pricing: z
    .looseObject({ price_details: z.looseObject({ price: str, product: str }).nullable().optional() })
    .nullable()
    .optional(),
});
export type StripeInvoiceLine = z.infer<typeof InvoiceLineSchema>;

export const InvoiceSchema = z.looseObject({
  id: z.string(),
  customer: z.union([z.string(), CustomerSchema]).nullable().optional(),
  customer_name: str,
  customer_email: str,
  status: z.enum(['draft', 'open', 'paid', 'uncollectible', 'void']).nullable().optional(),
  currency: z.string(),
  created: z.number().int(),
  subscription: z.union([z.string(), z.looseObject({ id: z.string() })]).nullable().optional(),
  parent: z
    .looseObject({ subscription_details: z.looseObject({ subscription: z.union([z.string(), z.looseObject({ id: z.string() })]).nullable().optional() }).nullable().optional() })
    .nullable()
    .optional(),
  lines: z.looseObject({ data: z.array(InvoiceLineSchema), has_more: z.boolean().optional() }),
  livemode: z.boolean().optional(),
});
export type StripeInvoice = z.infer<typeof InvoiceSchema>;

export const ProductSchema = z.looseObject({ id: z.string(), name: z.string() });
