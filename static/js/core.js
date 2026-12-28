// Shared state, dates, timezones, the clock and small helpers. Loaded first.

// Type colors — defaults, overridden by user settings
const DEFAULT_TYPE_COLORS = {
    "Product": "#e94560",
    "Customer/Partner/Community": "#4ecca3",
    "Content": "#ffc93c",
    "Team": "#d946ef",
    "Social Media": "#3b82f6",
    "Unqueued": "#6b7280",
    "Queued": "#84cc16",
    "Learn/Train": "#10b981",
    "Travel": "#f97316",
    "PTO": "#06b6d4"
};
let TYPE_COLORS = Object.assign({}, DEFAULT_TYPE_COLORS);

// Common timezones
const TIMEZONES = [
    { value: 'Pacific/Honolulu', label: 'Hawaii (HST)' },
    { value: 'America/Anchorage', label: 'Alaska (AKST)' },
    { value: 'America/Los_Angeles', label: 'Pacific (PST)' },
    { value: 'America/Denver', label: 'Mountain (MST)' },
    { value: 'America/Chicago', label: 'Central (CST)' },
    { value: 'America/New_York', label: 'Eastern (EST)' },
    { value: 'America/Halifax', label: 'Atlantic (AST)' },
    { value: 'America/St_Johns', label: 'Newfoundland (NST)' },
    { value: 'America/Sao_Paulo', label: 'Brasilia (BRT)' },
    { value: 'Atlantic/Azores', label: 'Azores (AZOT)' },
    { value: 'Europe/London', label: 'London (GMT/BST)' },
    { value: 'Europe/Paris', label: 'Paris (CET)' },
    { value: 'Europe/Berlin', label: 'Berlin (CET)' },
    { value: 'Europe/Moscow', label: 'Moscow (MSK)' },
    { value: 'Asia/Dubai', label: 'Dubai (GST)' },
    { value: 'Asia/Kolkata', label: 'India (IST)' },
    { value: 'Asia/Bangkok', label: 'Bangkok (ICT)' },
    { value: 'Asia/Shanghai', label: 'China (CST)' },
    { value: 'Asia/Tokyo', label: 'Tokyo (JST)' },
    { value: 'Australia/Sydney', label: 'Sydney (AEST)' },
    { value: 'Pacific/Auckland', label: 'New Zealand (NZST)' },
];

// Timer state
let timerState = 'idle';
let remainingSeconds = 25 * 60;
let totalSeconds = 25 * 60;
let timerInterval = null;
let sessionCount = 1;
let clockInterval = null;
let isBreak = false;
let lastPomodoro = { type: null, name: null, notes: null };
let weekOverviewOffset = 0; // 0 = this week, -1 = last week, etc.
let weekSelectedIndex = null; // Day shown on mobile; null = today (or first day)
let selectedPreset = 4; // Which duration preset is selected (1-4)
let pomodorosCompleted = 0; // Count for long break logic
let lastKnownDate = null; // Track date for midnight refresh
let pipWindow = null;

// Drag state for slidable timer
let isDragging = false;
let settings = {
    timer_preset_1: 5,
    timer_preset_2: 10,
    timer_preset_3: 15,
    timer_preset_4: 25,
    short_break_minutes: 5,
    long_break_minutes: 15,
    pomodoros_until_long_break: 4,
    always_use_short_break: false,
    tick_sound_enabled: true,
    timezone: 'auto',
    date_format: 'us',
    auto_start_after_break: false,
    tick_sound_during_breaks: false,
    bell_at_pomodoro_end: true,
    bell_at_break_end: true,
    pomodoro_types: [],
    show_timer_ticks: false,
    timer_snap_interval: 60, // seconds: 1, 30, or 60
    pip_timer_enabled: false
};

// Global app timezone - always use this instead of browser timezone
// Updated when settings load or timezone setting changes
let appTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

// Call after the settings load or the timezone changes
function updateAppTimezone() {
    const reportOnToday = currentDate === AcquacottaUtils.getTodayString(appTimezone);
    if (settings.timezone && settings.timezone !== 'auto') {
        appTimezone = settings.timezone;
    } else {
        appTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    }
    if (reportOnToday) currentDate = AcquacottaUtils.getTodayString(appTimezone);
}

// Flatpickr date picker instances
let addDatePicker = null;
let editDatePicker = null;

// Initialize or reinitialize Flatpickr with locale-aware week start
function initDatePickers() {
    const effectiveDateFormat = getEffectiveDateFormat();
    // US = Sunday first (0), EU/ISO = Monday first (1)
    const firstDay = effectiveDateFormat === 'us' ? 0 : 1;

    // Date format for display
    const dateFormat = effectiveDateFormat === 'eu' ? 'd/m/Y' :
                       effectiveDateFormat === 'iso' ? 'Y-m-d' : 'm/d/Y';

    const config = {
        dateFormat: 'Y-m-d',  // Internal format stays the same
        altInput: true,
        altFormat: dateFormat,
        locale: { firstDayOfWeek: firstDay },
        disableMobile: true  // Force calendar on mobile too
    };

    // Destroy existing instances if they exist
    if (addDatePicker) addDatePicker.destroy();
    if (editDatePicker) editDatePicker.destroy();

    // Initialize new instances
    addDatePicker = flatpickr('#add-date', config);
    editDatePicker = flatpickr('#edit-date', config);
}

// Time picker instances
let addTimePicker = null;
let editTimePicker = null;
let workingHoursStartPicker = null;
let workingHoursEndPicker = null;

function initTimePickers() {
    const is12Hour = getEffectiveClockFormat() === '12';

    const timeConfig = {
        enableTime: true,
        noCalendar: true,
        dateFormat: 'H:i',  // Always store in 24-hour format
        altInput: true,
        altFormat: is12Hour ? 'h:i K' : 'H:i',  // Display format based on setting
        time_24hr: !is12Hour,
        minuteIncrement: 30,
        disableMobile: true
    };

    // Destroy existing instances if they exist
    if (addTimePicker) addTimePicker.destroy();
    if (editTimePicker) editTimePicker.destroy();
    if (workingHoursStartPicker) workingHoursStartPicker.destroy();
    if (workingHoursEndPicker) workingHoursEndPicker.destroy();

    // Initialize new instances
    addTimePicker = flatpickr('#add-time', {
        ...timeConfig,
        defaultDate: '09:00',
        onChange: function() { updateAddPreview(); }
    });
    editTimePicker = flatpickr('#edit-time', timeConfig);
    workingHoursStartPicker = flatpickr('#working-hours-start', {
        ...timeConfig,
        defaultDate: settings.working_hours_start || '08:00',
        onChange: function(selectedDates, dateStr) {
            settings.working_hours_start = dateStr;
            autoSaveSettings();
        }
    });
    workingHoursEndPicker = flatpickr('#working-hours-end', {
        ...timeConfig,
        defaultDate: settings.working_hours_end || '17:00',
        onChange: function(selectedDates, dateStr) {
            settings.working_hours_end = dateStr;
            autoSaveSettings();
        }
    });
}

// Date formatting helper - uses appTimezone
function formatDate(date, format) {
    const d = new Date(date);
    const day = parseInt(d.toLocaleString('en-US', { day: 'numeric', timeZone: appTimezone }));
    const month = parseInt(d.toLocaleString('en-US', { month: 'numeric', timeZone: appTimezone }));
    const year = parseInt(d.toLocaleString('en-US', { year: 'numeric', timeZone: appTimezone }));
    const fmt = format || getEffectiveDateFormat();

    if (fmt === 'eu') {
        return `${day}/${month}/${year}`;
    } else if (fmt === 'iso') {
        return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    } else {
        // US format (default)
        return `${month}/${day}/${year}`;
    }
}

function formatDateWithDay(date, format) {
    const d = new Date(date);
    const dayName = d.toLocaleString('en-US', { weekday: 'short', timeZone: appTimezone });
    const day = parseInt(d.toLocaleString('en-US', { day: 'numeric', timeZone: appTimezone }));
    const month = parseInt(d.toLocaleString('en-US', { month: 'numeric', timeZone: appTimezone }));
    const monthName = d.toLocaleString('en-US', { month: 'short', timeZone: appTimezone });
    const year = parseInt(d.toLocaleString('en-US', { year: 'numeric', timeZone: appTimezone }));
    const fmt = format || getEffectiveDateFormat();

    if (fmt === 'eu') {
        return `${dayName}, ${day} ${monthName}`;
    } else if (fmt === 'iso') {
        return `${dayName}, ${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    } else {
        // US format (default)
        return `${dayName}, ${monthName} ${day}`;
    }
}

// Format date with day name in a specific timezone
function formatDateWithDayTz(date, tz) {
    const d = new Date(date);
    // Extract components in the specified timezone
    const dayName = d.toLocaleString('en-US', { weekday: 'short', timeZone: tz });
    const day = parseInt(d.toLocaleString('en-US', { day: 'numeric', timeZone: tz }));
    const month = parseInt(d.toLocaleString('en-US', { month: 'numeric', timeZone: tz }));
    const monthName = d.toLocaleString('en-US', { month: 'short', timeZone: tz });
    const year = parseInt(d.toLocaleString('en-US', { year: 'numeric', timeZone: tz }));
    const fmt = getEffectiveDateFormat();

    if (fmt === 'eu') {
        return `${dayName}, ${day} ${monthName}`;
    } else if (fmt === 'iso') {
        return `${dayName}, ${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    } else {
        // US format (default)
        return `${dayName}, ${monthName} ${day}`;
    }
}

// Clock functions

// Derive date format from timezone region
function getDateFormatForTimezone(tz) {
    if (!tz) return 'us';

    // America/* -> US format (MM/DD/YYYY, 12hr, Sunday first)
    if (tz.startsWith('America/') || tz.startsWith('US/')) {
        return 'us';
    }

    // Europe/*, Africa/*, Australia/*, Atlantic/*, Indian/* -> EU format (DD/MM/YYYY, 24hr, Monday first)
    if (tz.startsWith('Europe/') || tz.startsWith('Africa/') ||
        tz.startsWith('Australia/') || tz.startsWith('Atlantic/') ||
        tz.startsWith('Indian/')) {
        return 'eu';
    }

    // Asia/*, Pacific/* -> ISO format (YYYY-MM-DD, 24hr, Monday first)
    if (tz.startsWith('Asia/') || tz.startsWith('Pacific/')) {
        return 'iso';
    }

    // Default to US format
    return 'us';
}

// Get effective date format (resolves 'auto' to actual format)
function getEffectiveDateFormat() {
    if (settings.date_format === 'auto') {
        return getDateFormatForTimezone(getEffectiveTimezone());
    }
    return settings.date_format || 'us';
}

// Get effective clock format (resolves 'auto' based on timezone)
function getEffectiveClockFormat() {
    if (settings.clock_format === 'auto') {
        const dateFormat = getDateFormatForTimezone(getEffectiveTimezone());
        return dateFormat === 'us' ? '12' : '24';
    }
    return settings.clock_format || '12';
}

// Get effective period labels (resolves 'auto' based on timezone)
function getEffectivePeriodLabels() {
    if (settings.period_labels === 'auto') {
        const dateFormat = getDateFormatForTimezone(getEffectiveTimezone());
        return dateFormat === 'us' ? 'ampm' : 'morning';
    }
    return settings.period_labels || 'ampm';
}

function populateTimezoneDropdown() {
    const select = document.getElementById('timezone');
    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

    // Add "Automatic" option first with detected timezone
    const autoOption = document.createElement('option');
    autoOption.value = 'auto';
    autoOption.textContent = `Automatic (Currently ${browserTz} detected from browser)`;
    select.appendChild(autoOption);

    // Add browser's timezone if not in the standard list
    const inList = TIMEZONES.some(tz => tz.value === browserTz);
    if (!inList) {
        const option = document.createElement('option');
        option.value = browserTz;
        option.textContent = browserTz;
        select.appendChild(option);
    }

    TIMEZONES.forEach(tz => {
        const option = document.createElement('option');
        option.value = tz.value;
        option.textContent = tz.label;
        select.appendChild(option);
    });

    // Default to 'auto' if no timezone set, otherwise use saved setting
    select.value = settings.timezone || 'auto';
}

// Get the effective timezone - returns the global appTimezone
function getEffectiveTimezone() {
    return appTimezone;
}

function updateClock() {
    const tz = getEffectiveTimezone();
    const now = new Date();

    // Check for date change (midnight crossing or returning from background)
    const todayStr = now.toLocaleDateString('en-CA', { timeZone: tz });
    if (lastKnownDate !== null && lastKnownDate !== todayStr) {
        // Date has changed - refresh views to update "today" highlighting
        loadWeeklyOverview();
        // Refresh reports if on that tab
        const reportsTab = document.querySelector('.nav-btn[data-view="reports"]');
        if (reportsTab && reportsTab.classList.contains('active')) {
            loadReport();
        }
    }
    lastKnownDate = todayStr;

    const hour12 = getEffectiveClockFormat() === '12';

    const timeOptions = {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: hour12,
        timeZone: tz
    };
    const dateOptions = {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: tz
    };

    document.getElementById('clock-time').textContent = now.toLocaleTimeString('en-US', timeOptions);
    document.getElementById('clock-date').textContent = now.toLocaleDateString('en-US', dateOptions);
}

function startClock() {
    updateClock();
    clockInterval = setInterval(updateClock, 1000);
}

// Utility
// Safe in text and in quoted attributes: innerHTML serialization leaves
// quotes alone, so they are escaped here (an untrusted URL with a '"' in
// it must not close an href/src attribute).
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// A value as a string argument in an inline handler: onclick="f(${jsArg(id)})".
// The browser undoes HTML escapes before it runs the handler, so the value
// has to be a JavaScript literal first.
function jsArg(value) {
    return escapeHtml(JSON.stringify(String(value)));
}

// Announce status changes to screen readers
function announceStatus(message) {
    const el = document.getElementById('a11y-status');
    if (el) {
        el.textContent = '';
        // Brief delay so the browser registers the change
        setTimeout(() => { el.textContent = message; }, 100);
    }
}
