// The weekly overview under the timer.

// Weekly Overview functions
function navigateWeek(dir) {
    weekOverviewOffset += dir;
    loadWeeklyOverview();
}

function goToCurrentWeek() {
    weekOverviewOffset = 0;
    weekSelectedIndex = null;
    loadWeeklyOverview();
}

// The calendar day `days` after date's day in tz, as a UTC date: a local day is 23 or 25 hours when DST
// changes, so format the result with timeZone 'UTC'
function calendarDayInTz(date, tz, days) {
    const [year, month, day] = date.toLocaleDateString('en-CA', { timeZone: tz }).split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day + days));
}

async function loadWeeklyOverview() {
    const tz = appTimezone;
    const now = new Date();

    // US = Sunday first, EU/ISO = Monday first
    const sundayFirst = getEffectiveDateFormat() === 'us';

    // Start of the current week, counted on the calendar of the app timezone
    const todayStr = now.toLocaleDateString('en-CA', { timeZone: tz });
    const dayOfWeek = AcquacottaUtils.dayOfWeek(todayStr);
    const daysSinceWeekStart = sundayFirst ? dayOfWeek : (dayOfWeek + 6) % 7;
    const weekStartStr = AcquacottaUtils.addDays(todayStr, (weekOverviewOffset * 7) - daysSinceWeekStart);

    const startOfWeek = createDateInTimezone(weekStartStr, '00:00', tz);
    const endOfWeek = createDateInTimezone(AcquacottaUtils.addDays(weekStartStr, 7), '00:00', tz);

    const weekLabel = document.getElementById('week-overview-label');
    if (weekOverviewOffset === 0) {
        weekLabel.textContent = 'This Week';
    } else if (weekOverviewOffset === -1) {
        weekLabel.textContent = 'Last Week';
    } else {
        // Format date range
        const startMonth = startOfWeek.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: tz });
        const endDate = calendarDayInTz(startOfWeek, tz, 6);
        const endMonth = endDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
        weekLabel.textContent = `${startMonth} - ${endMonth}`;
    }

    const startISO = startOfWeek.toISOString();
    const endISO = endOfWeek.toISOString();

    try {
        const pomodoros = await Storage.getPomodoros(startISO, endISO);
        renderWeeklyGrid(pomodoros, startOfWeek, tz, sundayFirst);
        renderWeeklySummary(pomodoros);
    } catch (e) {
        console.error('Failed to load weekly overview:', e);
    }
}

function renderWeeklyGrid(pomodoros, startOfWeek, tz, sundayFirst) {
    const grid = document.getElementById('week-grid');
    // Day names in order based on week start
    const days = sundayFirst
        ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
        : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const today = new Date();
    const todayStr = today.toLocaleDateString('en-CA', { timeZone: tz });

    // Default the mobile selection to today when it's in view, else the first day
    if (weekSelectedIndex === null) {
        const todayIndex = Math.round((new Date(todayStr + 'T00:00:00') - new Date(startOfWeek.toLocaleDateString('en-CA', { timeZone: tz }) + 'T00:00:00')) / 86400000);
        weekSelectedIndex = todayIndex >= 0 && todayIndex < 7 ? todayIndex : 0;
    }
    const selectedIndex = weekSelectedIndex;

    let html = '';
    for (let i = 0; i < 7; i++) {
        const dayDate = calendarDayInTz(startOfWeek, tz, i);
        const dayStr = dayDate.toLocaleDateString('en-CA', { timeZone: 'UTC' });
        const isToday = dayStr === todayStr;
        const dayNum = dayDate.getUTCDate();

        // Filter pomodoros for this day
        const dayPomos = pomodoros.filter(p => {
            const pomoDate = new Date(p.start_time);
            return pomoDate.toLocaleDateString('en-CA', { timeZone: tz }) === dayStr;
        });

        // Split into AM/PM (noon = 12:00) using configured timezone
        const amPomos = dayPomos.filter(p => {
            const h = AcquacottaUtils.hourInTz(new Date(p.start_time), tz);
            return h < 12;
        });
        const pmPomos = dayPomos.filter(p => {
            const h = AcquacottaUtils.hourInTz(new Date(p.start_time), tz);
            return h >= 12;
        });

        const effectivePeriodLabels = getEffectivePeriodLabels();
        const amLabel = effectivePeriodLabels === 'morning' ? 'Morning' : 'AM';
        const pmLabel = effectivePeriodLabels === 'morning' ? 'Afternoon' : 'PM';

        const isSelected = i === selectedIndex;
        const fullDate = dayDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
        html += `<div class="week-day ${isSelected ? 'selected' : ''}">
            <div class="week-day-header ${isToday ? 'today' : ''}" role="button" tabindex="0"
                 aria-pressed="${isSelected}" aria-label="${fullDate}, ${dayPomos.length} pomodoros"
                 onclick="selectWeekDay(${i})" onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectWeekDay(${i}); }">
                <span class="week-day-name">${days[i]}</span> <span class="week-day-num">${dayNum}</span>
                <span class="week-day-count">${dayPomos.length || ''}</span>
            </div>
            <div class="week-day-body">
            <div class="week-day-section">
                <div class="week-day-section-label" onclick="addPomoToNextSlot('${dayStr}', true)">
                    ${amLabel}
                    <button class="week-section-add-btn" title="Add to next available slot">+</button>
                </div>
                ${renderDayPomos(amPomos, dayStr, true)}
            </div>
            <div class="week-day-section">
                <div class="week-day-section-label" onclick="addPomoToNextSlot('${dayStr}', false)">
                    ${pmLabel}
                    <button class="week-section-add-btn" title="Add to next available slot">+</button>
                </div>
                ${renderDayPomos(pmPomos, dayStr, false)}
            </div>
            </div>
        </div>`;
    }
    grid.innerHTML = html;
}

// Mobile shows one day at a time under the week strip; desktop ignores the selection
function selectWeekDay(index) {
    weekSelectedIndex = index;
    document.querySelectorAll('#week-grid .week-day').forEach((el, i) => {
        el.classList.toggle('selected', i === index);
        el.querySelector('.week-day-header').setAttribute('aria-pressed', i === index);
    });
}

// Redraw when rotation or resize crosses the mobile breakpoint; the chart picks labels vs legend at creation
(function () {
    const mq = window.matchMedia('(max-width: 768px)');
    const redraw = () => loadWeeklyOverview();
    // Safari < 14 only has addListener
    if (mq.addEventListener) mq.addEventListener('change', redraw);
    else mq.addListener(redraw);
})();

// Swipe the day agenda left/right to move between days, rolling into adjacent weeks
(function initWeekSwipe() {
    let startX = null, startY = null;
    document.addEventListener('DOMContentLoaded', () => {
        const grid = document.getElementById('week-grid');
        grid.addEventListener('touchstart', e => {
            startX = e.touches[0].clientX;
            startY = e.touches[0].clientY;
        }, { passive: true });
        grid.addEventListener('touchend', e => {
            if (startX === null || !window.matchMedia('(max-width: 768px)').matches) return;
            const target = AcquacottaUtils.weekSwipeTarget(weekSelectedIndex ?? 0,
                e.changedTouches[0].clientX - startX, e.changedTouches[0].clientY - startY);
            startX = null;
            if (!target) return;
            if (target.weekDelta) { weekSelectedIndex = target.index; navigateWeek(target.weekDelta); }
            else selectWeekDay(target.index);
        });
    });
})();

function renderDayPomos(pomos, dayStr, isAM) {
    if (pomos.length === 0) return '<div style="color: var(--text-secondary); font-size: 0.625rem;">—</div>';

    // Sort pomodoros by start time first
    const sortedPomos = [...pomos].sort((a, b) =>
        new Date(a.start_time) - new Date(b.start_time)
    );

    // Group by type + name, tracking earliest time and all IDs for each group
    const byTypeAndName = {};
    sortedPomos.forEach(p => {
        const key = `${p.type}|||${p.name || ''}`;
        if (!byTypeAndName[key]) {
            byTypeAndName[key] = {
                type: p.type,
                name: p.name || '',
                count: 0,
                earliestTime: p.start_time,
                ids: []
            };
        }
        byTypeAndName[key].count++;
        byTypeAndName[key].ids.push({ id: p.id, start_time: p.start_time });
    });

    // Sort groups by earliest time
    const sortedGroups = Object.values(byTypeAndName).sort((a, b) =>
        new Date(a.earliestTime) - new Date(b.earliestTime)
    );

    let html = '';
    for (const item of sortedGroups) {
        const color = TYPE_COLORS[item.type] || '#6b7280';
        const displayName = item.name || item.type;
        const countLabel = item.count > 1 ? `: ${item.count}` : '';
        // Sort IDs by start_time descending so we can delete latest first
        const sortedIds = item.ids.sort((a, b) => new Date(b.start_time) - new Date(a.start_time));
        const idsJson = JSON.stringify(sortedIds.map(i => i.id)).replace(/"/g, '&quot;');
        const typeEsc = item.type.replace(/'/g, "\\'").replace(/"/g, '&quot;');
        const nameEsc = item.name.replace(/'/g, "\\'").replace(/"/g, '&quot;');
        // Get the latest pomodoro ID for navigation
        const latestId = sortedIds[0].id.replace(/'/g, "\\'").replace(/"/g, '&quot;');
        html += `<div class="week-pomo" style="background: ${color}30; color: ${color};" title="${item.type}: ${item.name || '(no name)'}" onclick="navigateToPomodoro('${latestId}')">
            <span class="week-pomo-name">${displayName}</span><span class="week-pomo-count">${countLabel}</span>
            <div class="week-pomo-controls">
                <button class="week-pomo-btn remove" onclick="event.stopPropagation(); decrementPomoBlock(${idsJson})" title="Remove latest">−</button>
                <button class="week-pomo-btn add" onclick="event.stopPropagation(); incrementPomoBlock('${typeEsc}', '${nameEsc}', '${dayStr}', ${isAM})" title="Add another">+</button>
            </div>
        </div>`;
    }
    return html;
}

// Add a pomodoro of the same type/name on the specified day in a free slot
async function incrementPomoBlock(type, name, dayStr, isAM) {
    const tz = getEffectiveTimezone();

    // Get the selected duration from settings
    const duration = settings[`timer_preset_${selectedPreset}`] || 25;

    // Use working hours settings
    const workStart = settings.working_hours_start || '08:00';
    const workEnd = settings.working_hours_end || '17:00';
    const [workStartHour, workStartMin] = workStart.split(':').map(Number);
    const [workEndHour, workEndMin] = workEnd.split(':').map(Number);

    // Find a free time slot on that day
    // For AM: try slots from working hours start to 12:00 (every 30 min)
    // For PM: try slots from 12:00 to working hours end (every 30 min)
    const startHour = isAM ? workStartHour : 12;
    const startMin = isAM ? workStartMin : 0;
    const endHour = isAM ? 12 : workEndHour;
    const endMin = isAM ? 0 : workEndMin;

    // Fetch existing pomodoros for that day to find free slots
    const dayStart = createDateInTimezone(dayStr, '00:00', tz);
    const dayEnd = createDateInTimezone(dayStr, '23:59', tz);

    try {
        const existingPomos = await Storage.getPomodoros(dayStart.toISOString(), dayEnd.toISOString());

        // Find occupied time ranges
        const occupied = existingPomos.map(p => ({
            start: new Date(p.start_time),
            end: new Date(p.end_time)
        }));

        // Try to find a free slot (every 30 min)
        let freeSlotStart = null;
        const startTimeMinutes = startHour * 60 + startMin;
        const endTimeMinutes = endHour * 60 + endMin;

        for (let timeMinutes = startTimeMinutes; timeMinutes < endTimeMinutes; timeMinutes += 30) {
            const hour = Math.floor(timeMinutes / 60);
            const min = timeMinutes % 60;
            const timeStr = String(hour).padStart(2, '0') + ':' + String(min).padStart(2, '0');
            const slotStart = createDateInTimezone(dayStr, timeStr, tz);
            const slotEnd = new Date(slotStart.getTime() + duration * 60 * 1000);

            const isOccupied = occupied.some(o =>
                (slotStart < o.end && slotEnd > o.start)
            );

            if (!isOccupied) {
                freeSlotStart = slotStart;
                break;
            }
        }

        if (!freeSlotStart) {
            return;
        }

        const endTime = new Date(freeSlotStart.getTime() + duration * 60 * 1000);

        // Create the pomodoro using Storage
        await Storage.createManualPomodoro({
            type: type,
            name: name,
            start_time: freeSlotStart.toISOString(),
            end_time: endTime.toISOString(),
            duration_minutes: duration
        });

        await loadWeeklyOverview();
        updateLocalPomodoroCount();
        if (authStatus.logged_in) updateGooglePomodoroCount();
    } catch (e) {
        console.error('Error adding pomodoro:', e);
    }
}

// Delete the latest pomodoro from a group (first ID in the array is the latest)
async function decrementPomoBlock(ids) {
    if (!ids || ids.length === 0) return;

    // The first ID is the latest (sorted by start_time descending)
    const latestId = ids[0];

    try {
        await Storage.deletePomodoro(latestId);
        await loadWeeklyOverview();
        updateLocalPomodoroCount();
        if (authStatus.logged_in) updateGooglePomodoroCount();
    } catch (e) {
        console.error('Error deleting pomodoro:', e);
    }
}

// When user enters "12:00" in the app, we want that to mean 12:00 in appTimezone
function createDateInTimezone(dayStr, timeStr, tz) {
    return AcquacottaUtils.zonedTimeToUtc(dayStr, timeStr, tz);
}

// Add a pomodoro to the next available slot in morning or afternoon
async function addPomoToNextSlot(dayStr, isMorning) {
    const tz = getEffectiveTimezone();

    // Get the selected duration from settings
    const duration = settings[`timer_preset_${selectedPreset}`] || 25;

    // Use working hours settings
    const workStart = settings.working_hours_start || '08:00';
    const workEnd = settings.working_hours_end || '17:00';
    const [workStartHour, workStartMin] = workStart.split(':').map(Number);
    const [workEndHour, workEndMin] = workEnd.split(':').map(Number);

    // For Morning: from working hours start to 12:00
    // For Afternoon: from 12:00 to working hours end
    const startHour = isMorning ? workStartHour : 12;
    const startMin = isMorning ? workStartMin : 0;
    const endHour = isMorning ? 12 : workEndHour;
    const endMin = isMorning ? 0 : workEndMin;

    // Fetch existing pomodoros for that day to find free slots
    const dayStartTime = String(workStartHour).padStart(2, '0') + ':' + String(workStartMin).padStart(2, '0');
    const dayStart = createDateInTimezone(dayStr, '00:00', tz);
    const dayEnd = createDateInTimezone(dayStr, '23:59', tz);

    try {
        const existingPomos = await Storage.getPomodoros(dayStart.toISOString(), dayEnd.toISOString());

        // Find occupied time ranges
        const occupied = existingPomos.map(p => ({
            start: new Date(p.start_time),
            end: new Date(p.end_time)
        }));

        // Try to find a free slot (every 30 min)
        let freeSlotTime = null;
        const startTimeMinutes = startHour * 60 + startMin;
        const endTimeMinutes = endHour * 60 + endMin;

        for (let timeMinutes = startTimeMinutes; timeMinutes < endTimeMinutes; timeMinutes += 30) {
            const hour = Math.floor(timeMinutes / 60);
            const min = timeMinutes % 60;
            const timeStr = String(hour).padStart(2, '0') + ':' + String(min).padStart(2, '0');
            const slotStart = createDateInTimezone(dayStr, timeStr, tz);
            const slotEnd = new Date(slotStart.getTime() + duration * 60 * 1000);

            const isOccupied = occupied.some(o =>
                (slotStart < o.end && slotEnd > o.start)
            );

            if (!isOccupied) {
                freeSlotTime = timeStr;
                break;
            }
        }

        // Open add modal with the date and time pre-filled
        const date = new Date(dayStr + 'T' + (freeSlotTime || workStart) + ':00');
        if (addDatePicker) {
            addDatePicker.setDate(date, true);
        }
        if (addTimePicker) {
            addTimePicker.setDate(freeSlotTime || workStart, true);
        }
        document.getElementById('add-count').value = '1';
        document.getElementById('add-duration').value = duration;
        document.getElementById('add-error').style.display = 'none';
        updateAddPreview();
        document.getElementById('add-modal').classList.add('active');

        // Load existing pomodoros for conflict checking
        existingPomodoros = existingPomos;
    } catch (e) {
        console.error('Error finding slot:', e);
        // Fall back to opening modal with default time
        showAddModalForDate(dayStr);
    }
}

let weekTypeChart = null;

function renderWeeklySummary(pomodoros) {
    const totalPomos = pomodoros.length;
    const totalMinutes = pomodoros.reduce((sum, p) => sum + (p.duration_minutes || 0), 0);
    document.getElementById('week-pomo-count').textContent = totalPomos;
    document.getElementById('week-minutes-count').textContent = totalMinutes;

    // Count by type
    const byType = {};
    pomodoros.forEach(p => {
        byType[p.type] = (byType[p.type] || 0) + 1;
    });

    // Sort by count descending
    const sorted = Object.entries(byType).sort((a, b) => b[1] - a[1]);

    if (sorted.length === 0) {
        // Clear chart if exists
        if (weekTypeChart) {
            weekTypeChart.destroy();
            weekTypeChart = null;
        }
        return;
    }

    // Render pie chart
    const typeLabels = sorted.map(([type]) => type);
    const typeData = sorted.map(([, count]) => count);
    const typeColors = sorted.map(([type]) => TYPE_COLORS[type] || '#6b7280');

    if (weekTypeChart) weekTypeChart.destroy();

    // Calculate total for percentage calculations
    const total = typeData.reduce((a, b) => a + b, 0);

    // Labels drawn around the pie clip at phone width, so use a legend there
    const narrow = window.matchMedia('(max-width: 768px)').matches;

    weekTypeChart = new Chart(document.getElementById('week-type-chart'), {
        type: 'pie',
        data: {
            labels: narrow ? typeLabels.map((l, i) => `${l}: ${typeData[i]}`) : typeLabels,
            datasets: [{
                data: typeData,
                backgroundColor: typeColors,
                borderWidth: 2,
                borderColor: 'var(--bg-secondary)',
                datalabels: {
                    display: !narrow,
                    color: (ctx) => typeColors[ctx.dataIndex] || '#fff',
                    font: {
                        weight: 'bold',
                        size: 11
                    },
                    formatter: (value, ctx) => `${ctx.chart.data.labels[ctx.dataIndex]}: ${value}`,
                    anchor: 'end',
                    align: 'end',
                    offset: 8,
                    textAlign: 'center'
                }
            }]
        },
        plugins: [ChartDataLabels],
        options: {
            responsive: true,
            maintainAspectRatio: false,
            layout: {
                padding: narrow ? 8 : 50
            },
            plugins: {
                legend: {
                    display: narrow,
                    position: 'bottom',
                    labels: {
                        color: getComputedStyle(document.documentElement).getPropertyValue('--text-secondary').trim() || '#aaa',
                        boxWidth: 12,
                        padding: 10
                    }
                },
                tooltip: {
                    callbacks: {
                        label: (ctx) => {
                            const label = typeLabels[ctx.dataIndex] || '';
                            const value = ctx.raw;
                            const percentage = Math.round((value / total) * 100);
                            return `${label}: ${value} (${percentage}%)`;
                        }
                    }
                }
            }
        }
    });
}
