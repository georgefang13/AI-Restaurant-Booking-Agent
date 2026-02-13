import { Page } from 'playwright';
import { ReservationIntent, SeatingOption } from '../types.js';

// ============= SMART WAIT HELPERS =============

/**
 * Wait for a page transition after clicking something.
 * Returns as soon as a recognizable UI element appears, up to maxTimeout ms.
 */
async function waitForNextState(page: Page, maxTimeout = 3000): Promise<void> {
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
    // Timeout reached — move on with whatever loaded
  }
}

// ============= TYPES =============

export type PageState =
  | 'CONFIRMED'
  | 'ERROR'
  | 'VERIFICATION_CODE'
  | 'CREDIT_CARD_REQUIRED'
  | 'SEATING_PREFERENCE'
  | 'EXPERIENCE_SELECTION'
  | 'TERMS_REQUIRED'
  | 'CONTACT_FORM'
  | 'ADD_ONS'
  | 'TIME_SLOTS'
  | 'UNKNOWN';

export type FlowResult =
  | { status: 'CONFIRMED'; confirmationNumber?: string; restaurantName?: string; date?: string; time?: string; partySize?: number }
  | { status: 'VERIFICATION_CODE_REQUIRED'; restaurantName?: string; date?: string; time?: string; partySize?: number }
  | { status: 'NEEDS_SEATING_CHOICE'; options: SeatingOption[] }
  | { status: 'CREDIT_CARD_REQUIRED'; bookingUrl: string }
  | { status: 'NEED_FIRST_LAST_NAME' }
  | { status: 'NEED_EMAIL_OR_PHONE' }
  | { status: 'UNKNOWN_STATE'; pageSummary: string }
  | { status: 'ERROR'; error: string }
  | { status: 'STUCK'; lastState: string };

export interface FlowOptions {
  targetTime: string; // HH:MM 24h
  seatingPreference?: string; // chosen seating option name, if any
}

// ============= PENDING BOOKING STATE =============

let pendingBookingPage: Page | null = null;
let pendingBookingIntent: ReservationIntent | null = null;
let pendingBookingDetails: { date: string; time: string; partySize: number } | null = null;

export function getPendingBookingPage(): Page | null {
  return pendingBookingPage;
}

export function getPendingBookingState() {
  return { page: pendingBookingPage, intent: pendingBookingIntent, details: pendingBookingDetails };
}

export function clearPendingBooking() {
  pendingBookingPage = null;
  pendingBookingIntent = null;
  pendingBookingDetails = null;
}

// ============= TIME FORMATTING HELPERS =============

function formatTime12h(time24: string): string {
  const [hours, minutes] = time24.split(':').map(Number);
  const period = hours >= 12 ? 'PM' : 'AM';
  const hours12 = hours > 12 ? hours - 12 : hours === 0 ? 12 : hours;
  return `${hours12}:${minutes.toString().padStart(2, '0')} ${period}`;
}

// ============= STATE DETECTOR =============

/**
 * Detect the current page state using rule-based heuristics.
 * Order matters: check from most-specific to least-specific.
 */
export async function detectState(page: Page): Promise<PageState> {
  try {
    // 1. CONFIRMED - terminal success state
    const confirmedText = page.locator('text=/reservation confirmed|you\'re all set|thank you for dining/i');
    if (await confirmedText.first().isVisible().catch(() => false)) return 'CONFIRMED';

    // Also check URL for confirmation
    const url = page.url();
    if (url.includes('confirmation') || url.includes('booking/view')) return 'CONFIRMED';

    // 2. ERROR - terminal failure state (booking-specific errors only)
    const errorText = page.locator('text=/no longer available|something went wrong|we couldn\'t complete/i');
    if (await errorText.first().isVisible().catch(() => false)) return 'ERROR';

    // 3. VERIFICATION_CODE - iframe overlay takes priority
    const verifyIframe = page.locator('iframe#authenticationModalIframe, iframe[data-test="authenticationModalIframe"]');
    if (await verifyIframe.first().isVisible().catch(() => false)) return 'VERIFICATION_CODE';

    // 4. CREDIT_CARD_REQUIRED - bail out early
    const creditCardHeading = page.locator('text=/credit card required/i');
    const cardInput = page.locator('input[placeholder*="card" i], input[placeholder*="CVC" i], input[placeholder*="1234" i]');
    if (await creditCardHeading.first().isVisible().catch(() => false) ||
        await cardInput.first().isVisible().catch(() => false)) {
      return 'CREDIT_CARD_REQUIRED';
    }

    // 5. SEATING_PREFERENCE - appears after clicking a time slot, before contact form
    const seatingHeading = page.locator('text=/available seating|seating option|choose.+seating|select.+seating/i');
    const selectButtons = page.locator('button:has-text("Select")');
    if (await seatingHeading.first().isVisible().catch(() => false) &&
        await selectButtons.first().isVisible().catch(() => false)) {
      return 'SEATING_PREFERENCE';
    }

    // 6. EXPERIENCE_SELECTION - "Select an option" page with dining packages/experiences
    // Has Select buttons and headings like "Standard Reservation", "Optional $45 | ..."
    const experienceHeading = page.locator('text=/select an option/i');
    const standardOption = page.locator('text=/standard reservation/i');
    if (await experienceHeading.first().isVisible().catch(() => false) &&
        await selectButtons.first().isVisible().catch(() => false)) {
      return 'EXPERIENCE_SELECTION';
    }
    // Also detect if we see "Standard Reservation" with Select buttons but no "seating" heading
    if (await standardOption.first().isVisible().catch(() => false) &&
        await selectButtons.first().isVisible().catch(() => false)) {
      return 'EXPERIENCE_SELECTION';
    }

    // 7. TERMS_REQUIRED - unchecked required terms checkbox
    const termsLabel = page.locator('text=/I agree to the restaurant\'s terms|terms and conditions/i');
    const completeBtn = page.locator('button:has-text("Complete reservation"), button:has-text("Confirm")');
    if (await termsLabel.first().isVisible().catch(() => false) &&
        await completeBtn.first().isVisible().catch(() => false)) {
      // Check if the terms checkbox is unchecked
      const allCheckboxes = await page.$$('input[type="checkbox"]');
      for (const cb of allCheckboxes) {
        const parent = await cb.evaluate(el => el.closest('label, div, span')?.textContent || '');
        if (/terms and conditions/i.test(parent)) {
          const isChecked = await cb.isChecked().catch(() => true);
          if (!isChecked) return 'TERMS_REQUIRED';
        }
      }
    }

    // 7. CONTACT_FORM - has unfilled input fields for phone/email/name. If filled, we skip this state
    const phoneInput = page.locator('input[type="tel"], input[placeholder*="Phone" i]');
    const emailInput = page.locator('input[type="email"], input[placeholder*="Email" i]');
    const firstNameInput = page.locator('input[placeholder*="First" i], input[name*="first" i]');
    if (await phoneInput.first().isVisible().catch(() => false) ||
        await emailInput.first().isVisible().catch(() => false) ||
        await firstNameInput.first().isVisible().catch(() => false)) {
      // Check if any contact field is empty (unfilled)
      const phoneEmpty = await isInputEmpty(page, phoneInput);
      const emailEmpty = await isInputEmpty(page, emailInput);
      const firstEmpty = await isInputEmpty(page, firstNameInput);
      if (phoneEmpty || emailEmpty || firstEmpty) {
        return 'CONTACT_FORM';
      }
    }

    // 8. ADD_ONS - checkboxes visible with Complete button, no unfilled required inputs
    const marketingCheckbox = page.locator('text=/dining offers|news from this restaurant/i');
    if (await marketingCheckbox.first().isVisible().catch(() => false) &&
        await completeBtn.first().isVisible().catch(() => false)) {
      return 'ADD_ONS';
    }

    // If there's a Complete reservation button visible, treat as ADD_ONS
    if (await completeBtn.first().isVisible().catch(() => false)) {
      return 'ADD_ONS';
    }

    // 9. TIME_SLOTS - search results with time links (may have trailing asterisk)
    // Check this BEFORE "no availability" because the page can show both
    // (e.g., "no availability" text for a previous search alongside time slots)
    const timeLinks = await page.$$('a');
    let hasTimeSlots = false;
    for (const link of timeLinks) {
      const text = await link.textContent().catch(() => '');
      if (text && /^\d{1,2}:\d{2}\s*(AM|PM)\*?$/i.test(text.trim())) {
        hasTimeSlots = true;
        break;
      }
    }
    if (hasTimeSlots) return 'TIME_SLOTS';

    // 10. NO AVAILABILITY on search page - only if no time slots were found
    const noAvailText = page.locator('text=/no online availability|there\'s no online availability/i');
    if (await noAvailText.first().isVisible().catch(() => false)) return 'ERROR';

    return 'UNKNOWN';
  } catch (error) {
    console.error('Error detecting state:', error);
    return 'UNKNOWN';
  }
}

/** Check if an input locator's first visible element is empty */
async function isInputEmpty(page: Page, locator: ReturnType<Page['locator']>): Promise<boolean> {
  try {
    const isVisible = await locator.first().isVisible().catch(() => false);
    if (!isVisible) return false;
    const value = await locator.first().inputValue().catch(() => 'filled');
    return value === '';
  } catch {
    return false;
  }
}

// ============= HANDLERS =============

/**
 * Handle TIME_SLOTS state: click the requested time slot
 */
async function handleTimeSlots(page: Page, targetTime: string): Promise<boolean> {
  const time12 = formatTime12h(targetTime);
  console.log(`[TIME_SLOTS] Looking for time slot: ${time12}`);

  const timeSlotLink = page.locator(`a:has-text("${time12}")`).first();
  const isVisible = await timeSlotLink.isVisible().catch(() => false);

  if (isVisible) {
    console.log(`[TIME_SLOTS] Clicking: ${time12}`);
    await timeSlotLink.click();
    await waitForNextState(page, 4000);
    return true;
  }

  console.log(`[TIME_SLOTS] Time ${time12} not found on page`);
  return false;
}

/**
 * Handle SEATING_PREFERENCE state: extract options or click chosen one
 */
async function handleSeatingPreference(
  page: Page,
  chosenPreference?: string
): Promise<{ handled: boolean; options?: SeatingOption[] }> {
  if (chosenPreference) {
    // User already chose - click the matching Select button
    console.log(`[SEATING] Selecting: ${chosenPreference}`);
    const pref = chosenPreference.toLowerCase();

    // Strategy 1: Find a seatingOption div whose description matches
    const seatingOpts = await page.$$('[data-test^="seatingOption"]');
    for (const opt of seatingOpts) {
      const desc = (await opt.$eval('[data-test="seating-option-description"]', el => el.textContent?.trim() || '').catch(() => '')).toLowerCase();
      if (desc.includes(pref)) {
        const selectBtn = await opt.$('button:has-text("Select")');
        if (selectBtn) {
          console.log(`[SEATING] Matched via seatingOption description: ${desc}`);
          await selectBtn.click();
          await waitForNextState(page);
          return { handled: true };
        }
      }
    }

    // Strategy 2: Find a button whose aria-label contains the chosen preference
    const allSelectBtns = await page.$$('button:has-text("Select")');
    for (const btn of allSelectBtns) {
      const ariaLabel = (await btn.getAttribute('aria-label').catch(() => '') || '').toLowerCase();
      if (ariaLabel.includes(pref)) {
        console.log(`[SEATING] Matched via aria-label: ${ariaLabel}`);
        await btn.click();
        await waitForNextState(page);
        return { handled: true };
      }
    }

    // Strategy 3: Broad search through any div containing the preference text
    const divs = await page.$$('div');
    for (const div of divs) {
      const text = (await div.textContent().catch(() => '') || '').toLowerCase();
      if (text.includes(pref)) {
        const selectBtn = await div.$('button:has-text("Select")');
        if (selectBtn) {
          console.log(`[SEATING] Matched via div text content`);
          await selectBtn.click();
          await waitForNextState(page);
          return { handled: true };
        }
      }
    }

    // Last resort: click the first Select button
    if (allSelectBtns.length > 0) {
      console.log(`[SEATING] Fallback: clicking first Select button`);
      await allSelectBtns[0].click();
      await waitForNextState(page);
      return { handled: true };
    }

    return { handled: false };
  }

  // No preference chosen yet - extract the available options
  console.log('[SEATING] Extracting seating options...');
  const options: SeatingOption[] = [];

  // Strategy 1 (preferred): Use OpenTable's data-test="seatingOption-*" attributes.
  // Each individual option is wrapped in <div data-test="seatingOption-*">
  // containing a <span data-test="seating-option-description"> and a Select button.
  // Note: data-test="dining-area-section-*" is a PARENT that wraps multiple options.
  const seatingOptionDivs = await page.$$('div[data-test^="seatingOption"]');

  const allSelectBtns = await page.$$('button:has-text("Select")');
  console.log(`[SEATING] Found ${seatingOptionDivs.length} seatingOption elements, ${allSelectBtns.length} Select buttons`);

  if (seatingOptionDivs.length > 0) {
    for (const optDiv of seatingOptionDivs) {
      const info = await optDiv.evaluate(el => {
        const text = (el as HTMLElement).innerText || '';
        const btn = el.querySelector('button[aria-label]');
        const ariaLabel = btn?.getAttribute('aria-label') || '';
        const descEl = el.querySelector('[data-test="seating-option-description"]');
        const description = descEl?.textContent?.trim() || '';
        return { text, ariaLabel, description };
      }).catch(() => ({ text: '', ariaLabel: '', description: '' }));

      // Primary: use the seating-option-description span (e.g. "Standard", "Counter")
      let name = info.description;

      // Fallback: parse the TYPE from aria-label ("Select TYPE seating in the AREA dining area")
      if (!name) {
        const typeMatch = info.ariaLabel.match(/^Select\s+(.+?)\s+seating/i);
        if (typeMatch) {
          name = typeMatch[1].trim();
          // Capitalize first letter
          name = name.charAt(0).toUpperCase() + name.slice(1);
        }
      }

      // Last fallback: innerText lines
      if (!name) {
        const lines = info.text.split('\n').map(l => l.trim()).filter(l =>
          l.length > 0 && !/^select$/i.test(l)
        );
        name = lines[0] || 'Unknown option';
      }

      // Extract the dining area name from aria-label (the part after "in the")
      let area = '';
      const areaMatch = info.ariaLabel.match(/in the (.+?) dining area/i);
      if (areaMatch) {
        area = areaMatch[1].trim();
      }

      // Check for cost indicators
      const costMatch = info.text.match(/\$[\d,.]+|additional.+fee|surcharge/i);
      const cost = costMatch ? costMatch[0] : undefined;

      console.log(`[SEATING] Option: "${name}" (area: ${area || 'n/a'})`);
      options.push({ name, area, cost });
    }
  }

  // Fallback: if seatingOption divs found fewer options than Select buttons,
  // scan the buttons directly to catch any we missed
  if (options.length < allSelectBtns.length) {
    console.log(`[SEATING] Found ${options.length} options but ${allSelectBtns.length} buttons — scanning buttons for missing`);
    const knownNames = new Set(options.map(o => o.name.toLowerCase()));

    for (const btn of allSelectBtns) {
      const ariaLabel = await btn.getAttribute('aria-label').catch(() => '') || '';
      let name = '';

      // Extract TYPE from "Select TYPE seating in the AREA dining area"
      const typeMatch = ariaLabel.match(/^Select\s+(.+?)\s+seating/i);
      if (typeMatch) {
        name = typeMatch[1].trim();
        name = name.charAt(0).toUpperCase() + name.slice(1);
      } else if (ariaLabel) {
        name = ariaLabel;
      }

      // Fallback: nearby text
      if (!name) {
        const nearbyText = await btn.evaluate(el => {
          let container = el.parentElement;
          for (let i = 0; i < 5; i++) {
            if (!container) break;
            const text = (container as HTMLElement).innerText || '';
            if (text.length > 2 && text.length < 200) return text;
            container = container.parentElement;
          }
          return container?.textContent || '';
        }).catch(() => '');
        const lines = nearbyText.split('\n').map(l => l.trim()).filter(l =>
          l.length > 0 && !/^select$/i.test(l)
        );
        name = lines[0] || `Option ${options.length + 1}`;
      }

      if (!knownNames.has(name.toLowerCase())) {
        console.log(`[SEATING] Extra option from button: "${name}"`);
        options.push({ name, area: '', cost: undefined });
        knownNames.add(name.toLowerCase());
      }
    }
  }

  console.log(`[SEATING] Found ${options.length} options:`, options.map(o => o.name));
  return { handled: false, options };
}

/**
 * Handle EXPERIENCE_SELECTION state: auto-select "Standard Reservation"
 * These are dining package pages (e.g., "Standard Reservation" vs "$45 Ribeye Dinner")
 */
async function handleExperienceSelection(page: Page): Promise<boolean> {
  console.log('[EXPERIENCE] Selecting standard reservation...');

  // Strategy: find the Select button closest to "Standard Reservation" text
  // The page typically has sections with a heading and a Select button
  const allSelectBtns = await page.$$('button:has-text("Select")');
  
  for (const btn of allSelectBtns) {
    // Check if this button's nearby text contains "Standard"
    const nearbyText = await btn.evaluate(el => {
      // Walk up to find the parent section
      let container = el.parentElement;
      for (let i = 0; i < 5; i++) {
        if (container?.parentElement) container = container.parentElement;
        const text = container?.textContent || '';
        // Stop when we find a container with meaningful text
        if (text.length > 5 && text.length < 300) return text;
      }
      return container?.textContent || '';
    }).catch(() => '');

    if (/standard/i.test(nearbyText) && !/\$\d+/i.test(nearbyText)) {
      // This button is near "Standard" text and NOT a paid option
      console.log('[EXPERIENCE] Clicking Standard Reservation');
      await btn.click();
      await waitForNextState(page);
      return true;
    }
  }

  // Fallback: find "Standard Reservation" text element and click the
  // Select button inside the same container
  const standardSection = page.locator('text=/Standard Reservation/i');
  if (await standardSection.first().isVisible().catch(() => false)) {
    console.log('[EXPERIENCE] Fallback: locating Select button near Standard Reservation text');
    // Walk up from the "Standard Reservation" text to find a parent that contains a Select button
    const clicked = await standardSection.first().evaluate(el => {
      let container = el.parentElement;
      for (let i = 0; i < 8; i++) {
        if (!container) break;
        const btn = container.querySelector('button');
        if (btn && /select/i.test(btn.textContent || '')) {
          (btn as HTMLElement).click();
          return true;
        }
        container = container.parentElement;
      }
      return false;
    }).catch(() => false);

    if (clicked) {
      console.log('[EXPERIENCE] Clicked Select near Standard Reservation');
      await waitForNextState(page);
      return true;
    }
  }

  // Last resort: click the last Select button (Standard is often listed after premium)
  if (allSelectBtns.length > 0) {
    console.log('[EXPERIENCE] Last resort: clicking last Select button');
    await allSelectBtns[allSelectBtns.length - 1].click();
    await waitForNextState(page);
    return true;
  }

  return false;
}

/**
 * Handle CONTACT_FORM state: fill phone/email/name fields
 */
async function handleContactForm(
  page: Page,
  intent: ReservationIntent
): Promise<{ handled: boolean; needsInfo?: 'NEED_FIRST_LAST_NAME' | 'NEED_EMAIL_OR_PHONE' }> {
  console.log('[CONTACT_FORM] Filling form fields...');

  // Fill phone number if present
  const phoneInput = page.locator('input[type="tel"], input[placeholder*="Phone" i]');
  if (await phoneInput.first().isVisible().catch(() => false)) {
    const phoneValue = await phoneInput.first().inputValue().catch(() => '');
    if (!phoneValue && intent.contactPhone) {
      console.log('[CONTACT_FORM] Filling phone number');
      await phoneInput.first().fill(intent.contactPhone);
    } else if (!phoneValue && !intent.contactPhone) {
      // No phone, try email path
      if (intent.contactEmail) {
        // Click "Use email instead" if available
        const useEmailLink = page.locator('text=/Use email instead/i');
        if (await useEmailLink.first().isVisible().catch(() => false)) {
          console.log('[CONTACT_FORM] Clicking "Use email instead"');
          await useEmailLink.first().click();
          await page.waitForSelector('input[type="email"], input[placeholder*="Email" i]', { timeout: 2000 }).catch(() => {});

          const emailInput = page.locator('input[type="email"], input[placeholder*="Email" i]');
          if (await emailInput.first().isVisible().catch(() => false)) {
            await emailInput.first().fill(intent.contactEmail);
          }
        }
      } else {
        // Need contact info
        return { handled: false, needsInfo: 'NEED_EMAIL_OR_PHONE' };
      }
    }
  }

  // Fill email if visible and empty
  const emailInput = page.locator('input[type="email"], input[placeholder*="Email" i]');
  if (await emailInput.first().isVisible().catch(() => false)) {
    const emailValue = await emailInput.first().inputValue().catch(() => '');
    if (!emailValue && intent.contactEmail) {
      console.log('[CONTACT_FORM] Filling email');
      await emailInput.first().fill(intent.contactEmail);
    }
  }

  // Fill first name if field exists and is empty
  const firstNameInput = page.locator('input[placeholder*="First" i], input[name*="first" i]');
  if (await firstNameInput.first().isVisible().catch(() => false)) {
    const val = await firstNameInput.first().inputValue().catch(() => '');
    if (!val) {
      if (intent.firstName) {
        console.log('[CONTACT_FORM] Filling first name');
        await firstNameInput.first().fill(intent.firstName);
      } else {
        return { handled: false, needsInfo: 'NEED_FIRST_LAST_NAME' };
      }
    }
  }

  // Fill last name if field exists and is empty
  const lastNameInput = page.locator('input[placeholder*="Last" i], input[name*="last" i]');
  if (await lastNameInput.first().isVisible().catch(() => false)) {
    const val = await lastNameInput.first().inputValue().catch(() => '');
    if (!val) {
      if (intent.lastName) {
        console.log('[CONTACT_FORM] Filling last name');
        await lastNameInput.first().fill(intent.lastName);
      } else {
        return { handled: false, needsInfo: 'NEED_FIRST_LAST_NAME' };
      }
    }
  }

  // Fill occasion dropdown if provided
  if (intent.occasion && intent.occasion !== 'none') {
    const occasionSelect = await page.$('select[id*="occasion"], select[name*="occasion"]');
    if (occasionSelect) {
      console.log(`[CONTACT_FORM] Setting occasion: ${intent.occasion}`);
      const occasionMap: Record<string, string> = {
        'birthday': 'Birthday',
        'date_night': 'Date night',
        'anniversary': 'Anniversary',
        'business_meal': 'Business meal',
        'celebration': 'Celebration',
      };
      const label = occasionMap[intent.occasion] || intent.occasion;
      try {
        await occasionSelect.selectOption({ label });
      } catch {
        await occasionSelect.selectOption(label).catch(() => {});
      }
    }
  }

  // Fill special requests if provided
  if (intent.specialRequests) {
    const requestsInput = await page.$('textarea[placeholder*="special request" i], input[placeholder*="special request" i], textarea[name*="request"]');
    if (requestsInput) {
      const val = await requestsInput.inputValue().catch(() => '');
      if (!val) {
        console.log('[CONTACT_FORM] Filling special requests');
        await requestsInput.fill(intent.specialRequests);
      }
    }
  }

  // Try to click a Continue/Next/Complete button to advance
  const nextBtn = page.locator('button:has-text("Continue"), button:has-text("Next"), button:has-text("Complete reservation")').first();
  if (await nextBtn.isVisible().catch(() => false)) {
    console.log('[CONTACT_FORM] Clicking submit/next button');
    await nextBtn.click();
    await waitForNextState(page);
  }

  return { handled: true };
}

/**
 * Handle ADD_ONS state: set checkbox preferences and click Complete
 */
async function handleAddOns(page: Page): Promise<boolean> {
  console.log('[ADD_ONS] Setting checkbox preferences...');

  // Uncheck "Sign me up to receive dining offers" checkbox
  const allCheckboxes = await page.$$('input[type="checkbox"]');
  for (const cb of allCheckboxes) {
    const labelText = await cb.evaluate(el => {
      // Walk up to find label text
      const label = el.closest('label') || el.parentElement;
      return label?.textContent || '';
    }).catch(() => '');

    if (/dining offers|news from this restaurant/i.test(labelText)) {
      const isChecked = await cb.isChecked().catch(() => false);
      if (isChecked) {
        console.log('[ADD_ONS] Unchecking marketing email');
        await cb.uncheck().catch(() => {});
      }
    }

    if (/text updates|reminders about my reservations/i.test(labelText)) {
      const isChecked = await cb.isChecked().catch(() => false);
      if (!isChecked) {
        console.log('[ADD_ONS] Checking text updates');
        await cb.check().catch(() => {});
      }
    }
  }

  // Click "Complete reservation" button
  const completeBtn = page.locator('button:has-text("Complete reservation"), button:has-text("Confirm"), button[type="submit"]').first();
  if (await completeBtn.isVisible().catch(() => false)) {
    console.log('[ADD_ONS] Clicking Complete reservation');
    await completeBtn.click();
    await waitForNextState(page);
    return true;
  }

  return false;
}

/**
 * Handle TERMS_REQUIRED state: check the terms checkbox and submit
 */
async function handleTermsRequired(page: Page): Promise<boolean> {
  console.log('[TERMS] Checking terms and conditions...');

  const allCheckboxes = await page.$$('input[type="checkbox"]');
  for (const cb of allCheckboxes) {
    const labelText = await cb.evaluate(el => {
      const label = el.closest('label') || el.parentElement;
      return label?.textContent || '';
    }).catch(() => '');

    if (/terms and conditions|I agree/i.test(labelText)) {
      const isChecked = await cb.isChecked().catch(() => false);
      if (!isChecked) {
        console.log('[TERMS] Checking terms checkbox');
        await cb.check().catch(() => {});
      }
    }
  }

  // Don't click Complete here - let it fall through to ADD_ONS on the next loop iteration
  // which will handle the remaining checkboxes and click Complete
  return true;
}

/**
 * Handle CREDIT_CARD_REQUIRED state: extract URL and signal to agent
 */
function handleCreditCardRequired(page: Page): { bookingUrl: string } {
  console.log('[CREDIT_CARD] Credit card required - returning URL for manual booking');
  return { bookingUrl: page.url() };
}

/**
 * Handle VERIFICATION_CODE state: store page and signal to agent
 */
function handleVerificationCode(
  page: Page,
  intent: ReservationIntent,
  details: { date: string; time: string; partySize: number }
): void {
  console.log('[VERIFICATION] Verification code required - storing page for later');
  pendingBookingPage = page;
  pendingBookingIntent = intent;
  pendingBookingDetails = details;
}

/**
 * Extract a brief DOM summary for unknown states
 */
async function extractPageSummary(page: Page): Promise<string> {
  try {
    const summary = await page.evaluate(() => {
      const headings = Array.from(document.querySelectorAll('h1, h2, h3')).map(h => h.textContent?.trim()).filter(Boolean);
      const buttons = Array.from(document.querySelectorAll('button')).map(b => b.textContent?.trim()).filter(Boolean);
      const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).map(i => {
        const placeholder = i.getAttribute('placeholder') || '';
        const type = i.getAttribute('type') || 'text';
        return `${type}: ${placeholder}`;
      });
      const labels = Array.from(document.querySelectorAll('label')).map(l => l.textContent?.trim()).filter(Boolean);

      const parts: string[] = [];
      if (headings.length) parts.push(`Headings: ${headings.slice(0, 5).join(', ')}`);
      if (buttons.length) parts.push(`Buttons: ${buttons.slice(0, 8).join(', ')}`);
      if (inputs.length) parts.push(`Inputs: ${inputs.slice(0, 8).join(', ')}`);
      if (labels.length) parts.push(`Labels: ${labels.slice(0, 8).join(', ')}`);
      return parts.join('\n') || 'Empty page';
    });
    return summary;
  } catch {
    return 'Could not extract page summary';
  }
}

// ============= FLOW ENGINE =============

/**
 * Run the deterministic OBSERVE -> HANDLE loop.
 * Bounded to MAX_STEPS iterations to prevent infinite loops.
 */
export async function runFlowEngine(
  page: Page,
  intent: ReservationIntent,
  options: FlowOptions
): Promise<FlowResult> {
  const MAX_STEPS = 15;
  let lastState: PageState = 'UNKNOWN';
  let stepNum = 0;

  for (let i = 0; i < MAX_STEPS; i++) {
    stepNum = i + 1;
    const state = await detectState(page);
    lastState = state;

    // Screenshot every state transition
    // await page.screenshot({ path: `debug-flow-step-${stepNum}-${state}.png` }).catch(() => {});
    console.log(`[Flow step ${stepNum}] State: ${state}`);

    switch (state) {
      // ---- Terminal states ----
      case 'CONFIRMED': {
        const pageText = await page.textContent('body').catch(() => '') || '';
        const confMatch = pageText.match(/confirmation[:\s#]*([A-Z0-9-]+)/i);
        return {
          status: 'CONFIRMED',
          confirmationNumber: confMatch ? confMatch[1].trim() : undefined,
          restaurantName: intent.restaurant,
          date: options.targetTime ? intent.date : undefined,
          time: intent.time,
          partySize: intent.partySize,
        };
      }

      case 'ERROR': {
        const errorText = await page.textContent('body').catch(() => '') || '';
        const errorMsg = errorText.match(/no longer available|something went wrong|couldn't complete|error/i)?.[0] || 'Unknown error on page';
        return { status: 'ERROR', error: errorMsg };
      }

      // ---- States that return to the LLM ----
      case 'VERIFICATION_CODE': {
        handleVerificationCode(page, intent, {
          date: intent.date,
          time: intent.time,
          partySize: intent.partySize,
        });
        return {
          status: 'VERIFICATION_CODE_REQUIRED',
          restaurantName: intent.restaurant,
          date: intent.date,
          time: intent.time,
          partySize: intent.partySize,
        };
      }

      case 'CREDIT_CARD_REQUIRED': {
        const { bookingUrl } = handleCreditCardRequired(page);
        return { status: 'CREDIT_CARD_REQUIRED', bookingUrl };
      }

      case 'SEATING_PREFERENCE': {
        const { handled, options: seatOptions } = await handleSeatingPreference(page, options.seatingPreference);
        if (handled) {
          // Preference was selected, continue the loop
          break;
        }
        // Return options for the LLM to present to user
        return { status: 'NEEDS_SEATING_CHOICE', options: seatOptions || [] };
      }

      case 'EXPERIENCE_SELECTION': {
        const expHandled = await handleExperienceSelection(page);
        if (!expHandled) {
          return { status: 'ERROR', error: 'Could not select a reservation experience/package' };
        }
        break;
      }

      // ---- States handled deterministically ----
      case 'TIME_SLOTS': {
        const clicked = await handleTimeSlots(page, options.targetTime);
        if (!clicked) {
          return { status: 'ERROR', error: `Could not find time slot ${formatTime12h(options.targetTime)}` };
        }
        break;
      }

      case 'CONTACT_FORM': {
        const contactResult = await handleContactForm(page, intent);
        if (!contactResult.handled && contactResult.needsInfo) {
          if (contactResult.needsInfo === 'NEED_FIRST_LAST_NAME') {
            return { status: 'NEED_FIRST_LAST_NAME' };
          }
          return { status: 'NEED_EMAIL_OR_PHONE' };
        }
        break;
      }

      case 'TERMS_REQUIRED': {
        await handleTermsRequired(page);
        break;
      }

      case 'ADD_ONS': {
        const submitted = await handleAddOns(page);
        if (!submitted) {
          return { status: 'ERROR', error: 'Could not find Complete reservation button' };
        }
        break;
      }

      case 'UNKNOWN': {
        const summary = await extractPageSummary(page);
        console.log(`[UNKNOWN] Page summary:\n${summary}`);
        return { status: 'UNKNOWN_STATE', pageSummary: summary };
      }
    }

    // Brief pause between iterations
    await page.waitForTimeout(500);
  }

  return { status: 'STUCK', lastState };
}

// ============= VERIFICATION CODE ENTRY =============

/**
 * Enter verification code into the iframe modal and complete booking.
 */
export async function enterVerificationCode(code: string): Promise<FlowResult> {
  if (!pendingBookingPage || !pendingBookingIntent || !pendingBookingDetails) {
    return { status: 'ERROR', error: 'No pending booking found. Please start a new booking.' };
  }

  const page = pendingBookingPage;
  const intent = pendingBookingIntent;
  const { date, time, partySize } = pendingBookingDetails;

  try {
    // Verify page is still valid
    try {
      await page.title();
    } catch {
      clearPendingBooking();
      return { status: 'ERROR', error: 'Browser page was closed. Please start a new booking.' };
    }

    console.log(`[VERIFY] Entering verification code: ${code}`);
    // Wait for iframe or input to be ready (max 2s)
    await page.waitForSelector('iframe#authenticationModalIframe, iframe[data-test="authenticationModalIframe"], input[placeholder="Enter verification code"]', { timeout: 2000 }).catch(() => {});

    // Find the iframe
    const iframeElement = await page.$('iframe#authenticationModalIframe, iframe[data-test="authenticationModalIframe"]');

    if (!iframeElement) {
      // Try main page
      const mainInput = page.locator('input[placeholder="Enter verification code"]');
      if (await mainInput.isVisible().catch(() => false)) {
        await mainInput.click();
        await mainInput.fill(code);
        const continueBtn = page.locator('button:has-text("Continue")');
        if (await continueBtn.isVisible().catch(() => false)) {
          try { await continueBtn.click(); } catch { /* navigation expected */ }
        }
      } else {
        return { status: 'ERROR', error: 'Could not find verification iframe or input field' };
      }
    } else {
      const frame = await iframeElement.contentFrame();
      if (!frame) {
        return { status: 'ERROR', error: 'Could not access iframe content' };
      }

      console.log('[VERIFY] Switched to iframe context');
      await frame.waitForSelector('input[placeholder="Enter verification code"], input[type="text"]', { timeout: 10000 }).catch(() => null);

      // Find code input
      let codeInput = await frame.$('input[placeholder="Enter verification code"]');
      if (!codeInput) codeInput = await frame.$('input[type="text"]');
      if (!codeInput) {
        // Scan all inputs
        const inputs = await frame.$$('input');
        for (const input of inputs) {
          const placeholder = await input.getAttribute('placeholder');
          const value = await input.inputValue().catch(() => '');
          if (!placeholder?.toLowerCase().includes('phone') && !value) {
            codeInput = input;
            break;
          }
        }
      }

      if (!codeInput) {
        return { status: 'ERROR', error: 'Could not find verification code input in iframe' };
      }

      console.log('[VERIFY] Filling verification code...');
      await codeInput.click();
      await codeInput.fill(code);

      await page.waitForTimeout(500);

      // Click Continue button in iframe
      let continueButton = await frame.$('button:has-text("Continue")');
      if (!continueButton) {
        continueButton = await frame.$('button[type="submit"], button:has-text("Verify"), button:has-text("Submit")');
      }

      if (continueButton) {
        try {
          await continueButton.click();
          console.log('[VERIFY] Clicked Continue');
        } catch {
          console.log('[VERIFY] Navigation occurred (expected on success)');
        }
      } else {
        try { await codeInput.press('Enter'); } catch { /* navigation expected */ }
      }
    }

    // Wait for confirmation page
    console.log('[VERIFY] Waiting for confirmation...');
    try {
      await Promise.race([
        page.waitForSelector('text=/confirmed|you\'re all set|reservation is booked/i', { timeout: 5000 }),
        page.waitForURL(/confirmation|booking\/view/, { timeout: 5000 }),
      ]);
    } catch {
      // Timeout — still check the page below
    }
    // await page.screenshot({ path: 'debug-verification-result.png' }).catch(() => {});

    // Check for confirmation
    let pageText = '';
    try { pageText = await page.textContent('body') || ''; } catch { /* page navigated */ }

    const currentUrl = page.url();
    const isConfirmed =
      pageText.toLowerCase().includes('confirmed') ||
      pageText.toLowerCase().includes('reservation is booked') ||
      pageText.toLowerCase().includes('you\'re all set') ||
      currentUrl.includes('confirmation') ||
      currentUrl.includes('booking/view');

    if (isConfirmed) {
      console.log('[VERIFY] Reservation confirmed!');
      const confMatch = pageText.match(/confirmation[:\s#]*([A-Z0-9-]+)/i);

      clearPendingBooking();
      await page.close().catch(() => {});

      return {
        status: 'CONFIRMED',
        confirmationNumber: confMatch ? confMatch[1].trim() : undefined,
        restaurantName: intent.restaurant,
        date,
        time,
        partySize,
      };
    }

    return { status: 'ERROR', error: 'Verification may have failed - please check your phone for confirmation' };

  } catch (error) {
    console.error('[VERIFY] Error:', error);

    // Even on error, check if confirmation happened
    try {
      try {
        await Promise.race([
          page.waitForSelector('text=/confirmed|you\'re all set/i', { timeout: 2000 }),
          page.waitForURL(/confirmation|booking\/view/, { timeout: 2000 }),
        ]);
      } catch { /* timeout ok — still check text below */ }
      const pageText = await page.textContent('body') || '';
      const url = page.url();
      if (pageText.toLowerCase().includes('confirmed') || url.includes('confirmation') || url.includes('booking/view')) {
        console.log('[VERIFY] Confirmed despite error!');
        clearPendingBooking();
        await page.close().catch(() => {});
        return { status: 'CONFIRMED', restaurantName: intent.restaurant, date, time, partySize };
      }
    } catch { /* couldn't check */ }

    return { status: 'ERROR', error: error instanceof Error ? error.message : 'Unknown verification error' };
  }
}
