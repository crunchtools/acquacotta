// Loading the settings and the Settings tab's controls.

// Settings
async function loadSettings() {
    settings = await Storage.getSettings();

    // Pomodoro types (ensure it's an array)
    if (!settings.pomodoro_types || !Array.isArray(settings.pomodoro_types)) {
        settings.pomodoro_types = [];
    }

    // Load custom type colors from settings, merge with defaults
    TYPE_COLORS = Object.assign({}, DEFAULT_TYPE_COLORS, settings.type_colors || {});

    // Timer presets (defaults if not set)
    settings.timer_preset_1 = settings.timer_preset_1 ?? 5;
    settings.timer_preset_2 = settings.timer_preset_2 ?? 10;
    settings.timer_preset_3 = settings.timer_preset_3 ?? 15;
    settings.timer_preset_4 = settings.timer_preset_4 ?? 25;

    document.getElementById('preset1-duration').value = settings.timer_preset_1;
    document.getElementById('preset1-value').textContent = settings.timer_preset_1 + ' min';
    document.getElementById('preset2-duration').value = settings.timer_preset_2;
    document.getElementById('preset2-value').textContent = settings.timer_preset_2 + ' min';
    document.getElementById('preset3-duration').value = settings.timer_preset_3;
    document.getElementById('preset3-value').textContent = settings.timer_preset_3 + ' min';
    document.getElementById('preset4-duration').value = settings.timer_preset_4;
    document.getElementById('preset4-value').textContent = settings.timer_preset_4 + ' min';

    updatePresetButtons();

    // Breaks
    settings.short_break_minutes = settings.short_break_minutes ?? 5;
    settings.long_break_minutes = settings.long_break_minutes ?? 15;
    settings.pomodoros_until_long_break = settings.pomodoros_until_long_break ?? 4;

    document.getElementById('short-break').value = settings.short_break_minutes;
    document.getElementById('short-break-value').textContent = settings.short_break_minutes + ' min';
    document.getElementById('long-break').value = settings.long_break_minutes;
    document.getElementById('long-break-value').textContent = settings.long_break_minutes + ' min';
    document.getElementById('long-break-after').value = settings.pomodoros_until_long_break;
    document.getElementById('long-break-after-value').textContent = settings.pomodoros_until_long_break + ' pomodoros';

    // Always use short break (default to false)
    settings.always_use_short_break = settings.always_use_short_break === true;
    document.getElementById('always-short-break').checked = settings.always_use_short_break;

    // Sound enabled (default to true if not set)
    settings.tick_sound_enabled = settings.tick_sound_enabled !== false;
    document.getElementById('tick-sound-enabled').checked = settings.tick_sound_enabled;

    // Auto-start after break (default to false)
    settings.auto_start_after_break = settings.auto_start_after_break === true;
    document.getElementById('auto-start-after-break').checked = settings.auto_start_after_break;

    // Tick sound during breaks (default to false)
    settings.tick_sound_during_breaks = settings.tick_sound_during_breaks === true;
    document.getElementById('tick-sound-during-breaks').checked = settings.tick_sound_during_breaks;

    // Show notes field (default to false)
    settings.show_notes_field = settings.show_notes_field === true;
    document.getElementById('show-notes-field').checked = settings.show_notes_field;
    updateNotesFieldVisibility();

    // PiP timer (default to false)
    settings.pip_timer_enabled = settings.pip_timer_enabled === true;
    document.getElementById('pip-timer-enabled').checked = settings.pip_timer_enabled;
    updatePipButtonVisibility();

    // Show timer ticks (default to false)
    settings.show_timer_ticks = settings.show_timer_ticks === true;
    document.getElementById('show-timer-ticks').checked = settings.show_timer_ticks;
    updateTimerTicksVisibility();

    // Timer snap interval (default to 60 seconds)
    settings.timer_snap_interval = settings.timer_snap_interval || 60;
    document.getElementById('timer-snap-interval').value = settings.timer_snap_interval;

    // Working hours (default to 08:00 - 17:00)
    settings.working_hours_start = settings.working_hours_start || '08:00';
    settings.working_hours_end = settings.working_hours_end || '17:00';
    // Values are set in initTimePickers()

    // Bell at pomodoro end (default to true)
    settings.bell_at_pomodoro_end = settings.bell_at_pomodoro_end !== false;
    document.getElementById('bell-at-pomodoro-end').checked = settings.bell_at_pomodoro_end;

    // Bell at break end (default to true)
    settings.bell_at_break_end = settings.bell_at_break_end !== false;
    document.getElementById('bell-at-break-end').checked = settings.bell_at_break_end;

    // Sound volume (default to 50 if not set)
    const tickVolume = settings.tick_volume ?? 50;
    document.getElementById('tick-volume').value = tickVolume;
    document.getElementById('tick-volume-value').textContent = tickVolume + '%';
    settings.tick_volume = tickVolume;

    remainingSeconds = getSelectedDuration() * 60;
    totalSeconds = remainingSeconds;
    updateTimerDisplay();

    // Timezone (default to 'auto' which uses browser timezone)
    if (!settings.timezone) {
        settings.timezone = 'auto';
    }
    document.getElementById('timezone').value = settings.timezone;
    updateAppTimezone();  // Update global appTimezone
    updateClock();

    // Date format (default to auto)
    if (!settings.date_format) {
        settings.date_format = 'auto';
    }
    document.getElementById('date-format').value = settings.date_format;

    // Clock format (default to auto)
    if (!settings.clock_format) {
        settings.clock_format = 'auto';
    }
    document.getElementById('clock-format').value = settings.clock_format;

    // Period labels (default to auto)
    if (!settings.period_labels) {
        settings.period_labels = 'auto';
    }
    document.getElementById('period-labels').value = settings.period_labels;

    // Daily minutes goal (default to 300 = 12 pomodoros x 25 min)
    if (!settings.daily_minutes_goal) {
        settings.daily_minutes_goal = 300;
    }
    document.getElementById('daily-minutes-goal').value = settings.daily_minutes_goal;

    // Initialize date pickers with locale-aware week start
    initDatePickers();

    // Initialize time pickers
    initTimePickers();

    // Populate type dropdowns and settings list
    populateTypeDropdowns();
    renderTypesList();

    // Top-level tab order
    applyTabOrder();
    renderTabOrderList();

    updateBreakInfo();
    updateBreakButtonStyles();

    // Load plugin list
    loadPlugins();
}

// Timer preset sliders
[1, 2, 3, 4].forEach(n => {
    document.getElementById(`preset${n}-duration`).addEventListener('input', e => {
        document.getElementById(`preset${n}-value`).textContent = e.target.value + ' min';
        settings[`timer_preset_${n}`] = parseInt(e.target.value);
        updatePresetButtons();
        if (selectedPreset === n && timerState === 'idle') {
            remainingSeconds = parseInt(e.target.value) * 60;
            totalSeconds = remainingSeconds;
            updateTimerDisplay();
        }
    });
    document.getElementById(`preset${n}-duration`).addEventListener('change', e => {
        settings[`timer_preset_${n}`] = parseInt(e.target.value);
        autoSaveSettings();
    });
});

// Short break slider
document.getElementById('short-break').addEventListener('input', e => {
    document.getElementById('short-break-value').textContent = e.target.value + ' min';
    settings.short_break_minutes = parseInt(e.target.value);
});
document.getElementById('short-break').addEventListener('change', e => {
    settings.short_break_minutes = parseInt(e.target.value);
    autoSaveSettings();
});

// Long break slider
document.getElementById('long-break').addEventListener('input', e => {
    document.getElementById('long-break-value').textContent = e.target.value + ' min';
    settings.long_break_minutes = parseInt(e.target.value);
});
document.getElementById('long-break').addEventListener('change', e => {
    settings.long_break_minutes = parseInt(e.target.value);
    autoSaveSettings();
});

// Long break after N pomodoros slider
document.getElementById('long-break-after').addEventListener('input', e => {
    document.getElementById('long-break-after-value').textContent = e.target.value + ' pomodoros';
    settings.pomodoros_until_long_break = parseInt(e.target.value);
});
document.getElementById('long-break-after').addEventListener('change', e => {
    settings.pomodoros_until_long_break = parseInt(e.target.value);
    autoSaveSettings();
});

// Always use short break checkbox
document.getElementById('always-short-break').addEventListener('change', e => {
    settings.always_use_short_break = e.target.checked;
    autoSaveSettings();
});

// Tick sound checkbox - auto-save
document.getElementById('tick-sound-enabled').addEventListener('change', e => {
    settings.tick_sound_enabled = e.target.checked;
    autoSaveSettings();
});

// Auto-start after break checkbox - auto-save
document.getElementById('auto-start-after-break').addEventListener('change', e => {
    settings.auto_start_after_break = e.target.checked;
    autoSaveSettings();
});

// Tick sound during breaks checkbox - auto-save
document.getElementById('tick-sound-during-breaks').addEventListener('change', e => {
    settings.tick_sound_during_breaks = e.target.checked;
    autoSaveSettings();
});

// Show notes field checkbox - auto-save
document.getElementById('show-notes-field').addEventListener('change', e => {
    settings.show_notes_field = e.target.checked;
    updateNotesFieldVisibility();
    autoSaveSettings();
});

// PiP timer checkbox - auto-save
document.getElementById('pip-timer-enabled').addEventListener('change', e => {
    settings.pip_timer_enabled = e.target.checked;
    updatePipButtonVisibility();
    if (!e.target.checked && pipWindow && !pipWindow.closed) pipWindow.close();
    autoSaveSettings();
});

// Show timer ticks checkbox - auto-save
document.getElementById('show-timer-ticks').addEventListener('change', e => {
    settings.show_timer_ticks = e.target.checked;
    updateTimerTicksVisibility();
    autoSaveSettings();
});

// Timer snap interval - auto-save
document.getElementById('timer-snap-interval').addEventListener('change', e => {
    settings.timer_snap_interval = parseInt(e.target.value);
    autoSaveSettings();
});

// Working hours are handled by Flatpickr onChange in initTimePickers()

// Bell at pomodoro end checkbox - auto-save
document.getElementById('bell-at-pomodoro-end').addEventListener('change', e => {
    settings.bell_at_pomodoro_end = e.target.checked;
    autoSaveSettings();
});

// Bell at break end checkbox - auto-save
document.getElementById('bell-at-break-end').addEventListener('change', e => {
    settings.bell_at_break_end = e.target.checked;
    autoSaveSettings();
});

// Tick volume slider - auto-save
document.getElementById('tick-volume').addEventListener('input', e => {
    document.getElementById('tick-volume-value').textContent = e.target.value + '%';
    settings.tick_volume = parseInt(e.target.value);
    updateTickVolume();
});
document.getElementById('tick-volume').addEventListener('change', e => {
    settings.tick_volume = parseInt(e.target.value);
    autoSaveSettings();
});

// Timezone dropdown - auto-save and refresh views (auto settings derive from timezone)
document.getElementById('timezone').addEventListener('change', e => {
    settings.timezone = e.target.value;
    updateAppTimezone();  // Update global appTimezone
    updateClock();

    // Reinitialize pickers and views (auto settings will use new timezone)
    initDatePickers();
    initTimePickers();
    loadWeeklyOverview();
    if (document.getElementById('history-view').classList.contains('active')) {
        loadHistory();
    }
    if (document.getElementById('reports-view').classList.contains('active')) {
        loadReport();
    }

    autoSaveSettings();
});

// Date format dropdown - auto-save
document.getElementById('date-format').addEventListener('change', e => {
    settings.date_format = e.target.value;
    // Reinitialize date pickers with new week start day
    initDatePickers();
    // Reinitialize time pickers (12/24 hour format may change)
    initTimePickers();
    // Reload weekly overview to reflect new week start day
    loadWeeklyOverview();
    if (document.getElementById('history-view').classList.contains('active')) {
        loadHistory();
    }
    autoSaveSettings();
});

document.getElementById('clock-format').addEventListener('change', e => {
    settings.clock_format = e.target.value;
    updateClock(); // Immediately update clock display
    initTimePickers(); // Reinitialize time pickers with new format
    autoSaveSettings();
});

document.getElementById('period-labels').addEventListener('change', e => {
    settings.period_labels = e.target.value;
    loadWeeklyOverview(); // Reload to show new labels
    autoSaveSettings();
});

document.getElementById('daily-minutes-goal').addEventListener('change', e => {
    settings.daily_minutes_goal = parseInt(e.target.value) || 300;
    loadReport(); // Reload to show updated goal line
    autoSaveSettings();
});
