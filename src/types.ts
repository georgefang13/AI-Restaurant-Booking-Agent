import { z } from 'zod';

// Special occasion options for OpenTable
export const OccasionSchema = z.enum([
  'birthday',
  'date_night', 
  'anniversary',
  'business_meal',
  'celebration',
  'none',
]);
export type Occasion = z.infer<typeof OccasionSchema>;

// Reservation intent schema - what the user wants to book
export const ReservationIntentSchema = z.object({
  restaurant: z.string().describe('Restaurant name'),
  date: z.string().describe('Date in YYYY-MM-DD format'),
  time: z.string().describe('Time in HH:MM 24h format'),
  partySize: z.number().min(1).max(20).describe('Number of guests'),
  contactEmail: z.email().optional().describe('Contact email for reservation'),
  contactPhone: z.string().optional().describe('Contact phone number'),
  firstName: z.string().optional().describe('First name for reservation'),
  lastName: z.string().optional().describe('Last name for reservation'),
  occasion: OccasionSchema.optional().describe('Special occasion (birthday, date_night, anniversary, business_meal, celebration)'),
  specialRequests: z.string().optional().describe('Special requests or notes for the restaurant'),
});
export type ReservationIntent = z.infer<typeof ReservationIntentSchema>;

// Partial intent for incremental collection
export const PartialReservationIntentSchema = ReservationIntentSchema.partial();
export type PartialReservationIntent = z.infer<typeof PartialReservationIntentSchema>;

// Agent state machine states. UPDATE: Using system prompt to follow workflow instead.
// export const AgentStateSchema = z.enum([
//   'COLLECT_REQUIREMENTS',
//   'BOOK',
//   'VERIFY',
//   'RECOVER',
//   'DONE',
//   'FAILED',
// ]);
// export type AgentState = z.infer<typeof AgentStateSchema>;

// Time slot from OpenTable
export const TimeSlotSchema = z.object({
  time: z.string().describe('Time in HH:MM format'),
  available: z.boolean(),
  token: z.string().optional().describe('Slot token for booking'),
});
export type TimeSlot = z.infer<typeof TimeSlotSchema>;

// Restaurant search result
export const RestaurantResultSchema = z.object({
  id: z.string().describe('OpenTable restaurant ID'), // this is just the restaurant name rn...
  name: z.string(),
  url: z.url(),
  address: z.string().optional(),
  cuisine: z.string().optional(),
});
export type RestaurantResult = z.infer<typeof RestaurantResultSchema>;

// Availability check result
export const AvailabilityResultSchema = z.object({
  restaurantId: z.string(),
  restaurantName: z.string(),
  date: z.string(),
  requestedTime: z.string(),
  availableSlots: z.array(TimeSlotSchema),
  hasAvailability: z.boolean(),
});
export type AvailabilityResult = z.infer<typeof AvailabilityResultSchema>;

// Booking result - not used rn
// export const BookingResultSchema = z.object({
//   success: z.boolean(),
//   confirmationNumber: z.string().optional(),
//   confirmedTime: z.string().optional(),
//   confirmedDate: z.string().optional(),
//   confirmedPartySize: z.number().optional(),
//   restaurantName: z.string().optional(),
//   restaurantAddress: z.string().optional(),
//   error: z.string().optional(),
//   alternativeSlots: z.array(z.string()).optional(),
// });
// export type BookingResult = z.infer<typeof BookingResultSchema>;

// Intent extraction result
export const IntentExtractionResultSchema = z.object({
  intent: PartialReservationIntentSchema,
  missingFields: z.array(z.string()),
  isComplete: z.boolean(),
});
export type IntentExtractionResult = z.infer<typeof IntentExtractionResultSchema>;

// Seating option returned by the flow engine
export interface SeatingOption {
  name: string;
  area: string;
  cost?: string;
}

// Core required fields at the start
export const CORE_REQUIRED_FIELDS: (keyof ReservationIntent)[] = [
  'restaurant',
  'date',
  'time',
  'partySize',
];

// Helper to check if intent is complete enough to attempt booking
// Requires core fields + either phone OR email
export function isIntentComplete(intent: PartialReservationIntent): intent is ReservationIntent {
  const hasCoreFields = CORE_REQUIRED_FIELDS.every((field) => {
    const value = intent[field];
    return value !== undefined && value !== '';
  });
  const hasContact = Boolean(intent.contactPhone && intent.contactPhone !== '') || Boolean(intent.contactEmail && intent.contactEmail !== '');
  return hasCoreFields && hasContact;
}

// Helper to get missing fields
export function getMissingFields(intent: PartialReservationIntent): string[] {
  const missing: string[] = [];
  
  // Check core required fields
  for (const field of CORE_REQUIRED_FIELDS) {
    if (intent[field] === undefined || intent[field] === '') {
      missing.push(field);
    }
  }
  
  // Check contact - need at least one
  const hasPhone = intent.contactPhone && intent.contactPhone !== '';
  const hasEmail = intent.contactEmail && intent.contactEmail !== '';
  if (!hasPhone && !hasEmail) {
    missing.push('contactPhone or contactEmail');
  }
  
  return missing;
}
