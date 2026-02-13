import { tool } from 'ai';
import { z } from 'zod';
import { firefox, Browser, Page, BrowserContext } from 'playwright';
import {
  RestaurantResult,
  AvailabilityResult,
  TimeSlot,
  ReservationIntent,
} from '../types.js';
import {
  runFlowEngine,
  enterVerificationCode,
  FlowResult,
  FlowOptions,
  clearPendingBooking,
} from './flow-engine.js';

// ============= BROWSER STUFF =============

// Singleton browser instance for reuse
let browserInstance: Browser | null = null;
let browserContext: BrowserContext | null = null;

// Use headed mode by default (set HEADLESS=1 to run headless)
const HEADLESS = true;

/**
 * Get or create a browser instance (using Firefox to avoid OpenTable's bot detection)
 */
async function getBrowser(): Promise<Browser> {
  if (!browserInstance) {
    browserInstance = await firefox.launch({
      headless: HEADLESS,
      args: ['--no-sandbox'],
    });
  }
  return browserInstance;
}

/**
 * Get or create a browser context with persistent cookies
 */
async function getContext(): Promise<BrowserContext> {
  if (!browserContext) {
    const browser = await getBrowser();
    browserContext = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:121.0) Gecko/20100101 Firefox/121.0',
      viewport: { width: 1280, height: 720 },
      locale: 'en-US',
    });
  }
  return browserContext;
}

/**
 * Create a new page in the browser context
 */
async function createPage(): Promise<Page> {
  const context = await getContext();
  return context.newPage();
}

/**
 * Close the browser when done
 */
export async function closeBrowser(): Promise<void> {
  clearPendingBooking();
  if (browserContext) {
    await browserContext.close();
    browserContext = null;
  }
  if (browserInstance) {
    await browserInstance.close();
    browserInstance = null;
  }
}

// ============= Time Formatting Helpers =============

/**
 * Convert 24h time to 12h format for OpenTable
 */
function formatTime12h(time24: string): string {
  const [hours, minutes] = time24.split(':').map(Number);
  const period = hours >= 12 ? 'PM' : 'AM';
  const hours12 = hours > 12 ? hours - 12 : hours === 0 ? 12 : hours;
  return `${hours12}:${minutes.toString().padStart(2, '0')} ${period}`;
}

/**
 * Convert 12h time to 24h format
 */
function formatTime24h(time12: string): string {
  const match = time12.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!match) return time12;
  
  let hours = parseInt(match[1]);
  const minutes = match[2];
  const period = match[3].toUpperCase();
  
  if (period === 'PM' && hours !== 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  
  return `${hours.toString().padStart(2, '0')}:${minutes}`;
}

// ============= SMART WAIT HELPERS =============

/**
 * Wait for OpenTable search results to load (time slots or "no availability" message).
 * Returns as soon as content appears, up to maxTimeout ms.
 */
async function waitForSearchResults(page: Page, maxTimeout = 4000): Promise<void> {
  try {
    await Promise.race([
      page.waitForSelector('a:has-text("AM"), a:has-text("PM")', { timeout: maxTimeout }),
      page.waitForSelector('text=/no online availability|Find next available/i', { timeout: maxTimeout }),
      page.waitForSelector('[data-test="available-seating-options-header"]', { timeout: maxTimeout }),
    ]);
  } catch {
    // Timeout reached — move on with whatever loaded
  }
}

/**
 * Wait for a page transition after clicking something (e.g., time slot, Select button).
 * Waits for common post-click indicators, up to maxTimeout ms.
 */
async function waitForPageTransition(page: Page, maxTimeout = 3000): Promise<void> {
  try {
    await Promise.race([
      page.waitForSelector('[data-test="available-seating-options-header"]', { timeout: maxTimeout }),
      page.waitForSelector('[data-test^="dining-area-section"]', { timeout: maxTimeout }),
      page.waitForSelector('text=/select an option/i', { timeout: maxTimeout }),
      page.waitForSelector('input[type="tel"], input[type="email"]', { timeout: maxTimeout }),
      page.waitForSelector('text=/reservation confirmed|you\'re all set/i', { timeout: maxTimeout }),
      page.waitForSelector('iframe#authenticationModalIframe', { timeout: maxTimeout }),
      page.waitForSelector('button:has-text("Complete reservation")', { timeout: maxTimeout }),
      page.waitForSelector('text=/credit card required/i', { timeout: maxTimeout }),
    ]);
  } catch {
    // Timeout reached — move on
  }
}

// ============= IMPL FUNCTIONS =============

/**
 * Search for a restaurant on OpenTable w/ direct search URL approach which is more reliable than UI interaction
 */
async function searchRestaurantImpl(restaurantName: string, location?: string): Promise<RestaurantResult | null> {
  const searchTerm = location ? `${restaurantName} ${location}` : restaurantName;
  console.log(`Restaurant search: "${searchTerm}"`);
  
  return {
    id: restaurantName,
    name: restaurantName,
    url: `https://www.opentable.com/s?term=${encodeURIComponent(searchTerm)}`,
  };
}

/**
 * Check availability for a restaurant using the search page approach. Uses browser automation
 */
async function checkAvailabilityImpl(
  restaurantId: string,
  restaurantUrl: string,
  date: string,
  time: string,
  partySize: number
): Promise<AvailabilityResult> {
  // Prevent the LLM date hallucination issue
  const now = new Date();
  const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (date < todayLocal) {
    // The date itself is in the past (not just the time), fix the year
    const correctedYear = now.getFullYear();
    const corrected = date.replace(/^\d{4}/, String(correctedYear));
    if (corrected < todayLocal) {
      date = date.replace(/^\d{4}/, String(correctedYear + 1));
    } else {
      date = corrected;
    }
    console.log(`[WARN] Date was in the past, corrected to: ${date}`);
  }

  const page = await createPage();
  
  try {
    const dateTime = `${date}T${time}:00`;
    const searchUrl = `https://www.opentable.com/s?dateTime=${encodeURIComponent(dateTime)}&covers=${partySize}&term=${encodeURIComponent(restaurantId)}`;
    
    console.log(`Checking availability at: ${searchUrl}`);
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForSearchResults(page);
    
    const slots: TimeSlot[] = [];
    const seenTimes = new Set<string>();
    
    const allLinks = await page.$$('a'); // find all links on the page
    
    for (const link of allLinks) {
      const text = await link.textContent();
      // Match time patterns like "9:00 PM", "9:00 PM*" (asterisk means special conditions)
      if (text && /^\d{1,2}:\d{2}\s*(AM|PM)\*?$/i.test(text.trim())) {
        // Strip any trailing asterisk before parsing
        const time12 = text.trim().replace(/\*$/, '');
        const time24 = formatTime24h(time12);
        
        if (!seenTimes.has(time24)) {
          seenTimes.add(time24);
          const ariaDisabled = await link.getAttribute('aria-disabled');
          const isDisabled = await link.getAttribute('disabled');
          
          slots.push({
            time: time24,
            available: ariaDisabled !== 'true' && isDisabled === null,
          });
        }
      }
    }
    
    slots.sort((a, b) => a.time.localeCompare(b.time));
    console.log(`Found ${slots.length} available time slots: ${slots.map(s => formatTime12h(s.time)).join(', ')}`);
    
    const findNextAvailable = await page.locator('text=Find next available').first(); // find the "Find next available" button
    const hasNoAvailability = await findNextAvailable.isVisible().catch(() => false); 
    
    const nameElement = await page.$('h2 a');
    const restaurantName = nameElement ? await nameElement.textContent() : restaurantId;
    
    const hasAvailability = slots.length > 0 && slots.some(s => s.available);
    
    if (!hasAvailability && hasNoAvailability) {
      console.log('No availability found for requested time');
    }
    
    return {
      restaurantId,
      restaurantName: restaurantName?.trim() || restaurantId,
      date,
      requestedTime: time,
      availableSlots: slots,
      hasAvailability,
    };
    
  } catch (error) {
    console.error('Error checking availability:', error);
    return {
      restaurantId,
      restaurantName: restaurantId,
      date,
      requestedTime: time,
      availableSlots: [],
      hasAvailability: false,
    };
  } finally {
    await page.close();
  }
}

/**
 * Book a slot using the flow engine.
 * Navigates to the search page, then hands off to the OBSERVE -> HANDLE loop.
 */
async function bookSlotImpl(
  date: string,
  time: string,
  partySize: number,
  intent: ReservationIntent,
  seatingPreference?: string
): Promise<FlowResult> {
  // Guard against LLM hallucinating a past year (e.g., 2025 instead of 2026).
  // Only compare the DATE portion (ignore time) to avoid overcorrecting
  // when e.g. user asks for 6pm but it's currently 8pm today.
  const now = new Date();
  const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (date < todayLocal) {
    const correctedYear = now.getFullYear();
    const corrected = date.replace(/^\d{4}/, String(correctedYear));
    if (corrected < todayLocal) {
      date = date.replace(/^\d{4}/, String(correctedYear + 1));
    } else {
      date = corrected;
    }
    intent.date = date;
    console.log(`[WARN] Date was in the past, corrected to: ${date}`);
  }

  const page = await createPage();
  
  try {
    // Navigate to the search page with time/date/party parameters
    const dateTime = `${date}T${time}:00`;
    const searchUrl = `https://www.opentable.com/s?dateTime=${encodeURIComponent(dateTime)}&covers=${partySize}&term=${encodeURIComponent(intent.restaurant)}`;
    
    console.log(`Navigating to: ${searchUrl}`);
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForSearchResults(page);
    
    // Hand off to the flow engine
    const flowOptions: FlowOptions = {
      targetTime: time,
      seatingPreference,
    };
    
    const result = await runFlowEngine(page, intent, flowOptions);
    
    // Close page unless it's being held for verification
    if (result.status !== 'VERIFICATION_CODE_REQUIRED') {
      await page.close().catch(() => {});
    }
    
    return result;
    
  } catch (error) {
    console.error('Error in booking flow:', error);
    await page.close().catch(() => {});
    return {
      status: 'ERROR',
      error: error instanceof Error ? error.message : 'Unknown error during booking',
    };
  }
}

// ============= TOOL DEFINITIONS =============

/**
 * Tool to search for a restaurant on OpenTable
 */
export const searchRestaurantTool = tool({
  description: `Search for a restaurant on OpenTable by name. Returns the restaurant's OpenTable ID, URL, and basic info.
Use this to find the restaurant before checking availability or booking.`,
  inputSchema: z.object({
    restaurantName: z.string().describe('Name of the restaurant to search for'),
    location: z.string().optional().describe('City or area to search in (optional)'),
  }),
  execute: async ({ restaurantName, location }) => {
    const result = await searchRestaurantImpl(restaurantName, location);
    if (!result) {
      return { found: false, error: `Could not find restaurant "${restaurantName}" on OpenTable` };
    }
    return { found: true, ...result };
  },
});

/**
 * Tool to check availability at a restaurant
 */
export const checkAvailabilityTool = tool({
  description: `Check available reservation times at a restaurant for a specific date, time, and party size.
Returns a list of available time slots near the requested time.`,
  inputSchema: z.object({
    restaurantId: z.string().describe('OpenTable restaurant ID or name'),
    restaurantUrl: z.string().describe('OpenTable restaurant URL'),
    date: z.string().describe(`Date in YYYY-MM-DD format. The current year is ${new Date().getFullYear()} - use it unless the user specified a different year.`),
    time: z.string().describe('Preferred time in HH:MM 24h format'),
    partySize: z.number().describe('Number of guests'),
  }),
  execute: async ({ restaurantId, restaurantUrl, date, time, partySize }) => {
    return await checkAvailabilityImpl(restaurantId, restaurantUrl, date, time, partySize);
  },
});

/**
 * Tool to book a reservation using the flow engine.
 * 
 * Returns structured results:
 * - CONFIRMED: Booking succeeded
 * - VERIFICATION_CODE_REQUIRED: Need phone verification code from user
 * - NEEDS_SEATING_CHOICE: Restaurant requires seating preference; options are provided
 * - CREDIT_CARD_REQUIRED: Restaurant requires credit card; booking URL provided for manual completion
 * - NEED_FIRST_LAST_NAME: The booking form requires first/last name
 * - NEED_EMAIL_OR_PHONE: The booking form requires contact info
 * - UNKNOWN_STATE: Encountered an unexpected page; page summary provided
 * - ERROR: Something went wrong
 * - STUCK: Flow engine exceeded max steps
 */
export const bookSlotTool = tool({
  description: `Book a reservation at a restaurant using a deterministic flow engine.
      Returns a structured status indicating what happened. Possible statuses:
      - CONFIRMED: Reservation was successfully made
      - VERIFICATION_CODE_REQUIRED: OpenTable sent a code to the user's phone - ask user for it
      - NEEDS_SEATING_CHOICE: Restaurant has seating options (e.g., indoor/outdoor/bar) - present options to user and re-call with seatingPreference
      - CREDIT_CARD_REQUIRED: Reservation requires a credit card - inform user and provide the bookingUrl for manual completion
      - NEED_FIRST_LAST_NAME: The form needs the user's name - ask user and re-call with firstName/lastName
      - NEED_EMAIL_OR_PHONE: The form needs contact info - ask user and re-call
      - UNKNOWN_STATE: Unexpected page - a pageSummary is provided
      - ERROR: Something went wrong
      - STUCK: Flow engine could not progress`,
  inputSchema: z.object({
    date: z.string().describe(`Date in YYYY-MM-DD format. The current year is ${new Date().getFullYear()} - use it unless the user specified a different year.`),
    time: z.string().describe('Time slot to book in HH:MM 24h format'),
    partySize: z.number().describe('Number of guests'),
    restaurant: z.string().describe('Restaurant name'),
    phone: z.string().optional().describe('Phone number (preferred contact method)'),
    email: z.string().optional().describe('Email address (alternative contact method)'),
    firstName: z.string().optional().describe('First name for reservation'),
    lastName: z.string().optional().describe('Last name for reservation'),
    occasion: z.enum(['birthday', 'date_night', 'anniversary', 'business_meal', 'celebration', 'none']).optional().describe('Special occasion'),
    specialRequests: z.string().optional().describe('Special requests or notes'),
    seatingPreference: z.string().optional().describe('Chosen seating option name (from NEEDS_SEATING_CHOICE response)'),
  }),
  execute: async ({ date, time, partySize, restaurant, phone, email, firstName, lastName, occasion, specialRequests, seatingPreference }) => {
    const intent: ReservationIntent = {
      restaurant,
      date,
      time,
      partySize,
      contactPhone: phone,
      contactEmail: email,
      firstName,
      lastName,
      occasion: occasion as ReservationIntent['occasion'],
      specialRequests,
    };
    return await bookSlotImpl(date, time, partySize, intent, seatingPreference);
  },
});

/**
 * Tool to enter verification code sent to phone
 */
export const enterVerificationCodeTool = tool({
  description: `Enter the verification code that OpenTable sent to the user's phone to complete the booking.
Use this when the bookSlot tool returned status VERIFICATION_CODE_REQUIRED.`,
  inputSchema: z.object({
    code: z.string().describe('The verification code sent to the user\'s phone (usually 4-6 digits)'),
  }),
  execute: async ({ code }) => {
    return await enterVerificationCode(code);
  },
});

/**
 * Tool to signal completion with final result. No execute, just signal. 
 */
export const doneTool = tool({
  description: `Signal that the booking process is complete. Use this when:
- A reservation has been successfully made (include confirmation details)
- The booking has failed and cannot be recovered (include error reason)
- The user has cancelled the booking request`,
  inputSchema: z.object({
    success: z.boolean().describe('Whether the booking was successful'),
    confirmationNumber: z.string().optional().describe('Confirmation number if successful'),
    restaurantName: z.string().optional().describe('Restaurant name'),
    date: z.string().optional().describe('Confirmed date'),
    time: z.string().optional().describe('Confirmed time'),
    partySize: z.number().optional().describe('Confirmed party size'),
    message: z.string().describe('Summary message for the user'),
    error: z.string().optional().describe('Error message if failed'),
  }),
  // No execute function - this stops the agent loop
});
