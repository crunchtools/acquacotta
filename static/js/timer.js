// The timer, breaks, sounds, picture-in-picture and the draggable dial.

// Bell sound using Web Audio API
let audioContext = null;
function playBellSound() {
    if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    const now = audioContext.currentTime;

    // A chord decays more like a bell than a single tone
    const frequencies = [523.25, 659.25, 783.99]; // C5, E5, G5 chord

    frequencies.forEach((freq, i) => {
        const oscillator = audioContext.createOscillator();
        const gainNode = audioContext.createGain();

        oscillator.connect(gainNode);
        gainNode.connect(audioContext.destination);

        oscillator.frequency.value = freq;
        oscillator.type = 'sine';

        // Bell envelope: quick attack, slow decay
        const volume = (settings.tick_volume ?? 50) / 100 * 0.3;
        gainNode.gain.setValueAtTime(0, now);
        gainNode.gain.linearRampToValueAtTime(volume, now + 0.01);
        gainNode.gain.exponentialRampToValueAtTime(0.001, now + 1.5);

        oscillator.start(now + i * 0.05);
        oscillator.stop(now + 1.5);
    });
}

// Audio element for tick sound (60 Minutes recording)
let tickAudio = null;

function initTickAudio() {
    if (!tickAudio) {
        tickAudio = new Audio('/static/tick.mp3');
        tickAudio.loop = true;
    }
}

function updateTickVolume() {
    if (tickAudio) {
        const vol = Math.pow((settings.tick_volume ?? 50) / 100, 2);
        tickAudio.volume = vol;
    }
}

function startTickSound() {
    if (!settings.tick_sound_enabled) return;
    initTickAudio();
    updateTickVolume();
    tickAudio.currentTime = 0;
    tickAudio.play().catch(e => console.log('Audio play failed:', e));
}

function stopTickSound() {
    if (tickAudio) {
        tickAudio.pause();
        tickAudio.currentTime = 0;
    }
}

// Timer functions
const circumference = 2 * Math.PI * 120;
const maxDragSeconds = 25 * 60; // 25 minutes max (standard pomodoro)

// Drag utility functions for slidable timer
function getTimerCenter() {
    const timerRing = document.querySelector('.timer-ring');
    const rect = timerRing.getBoundingClientRect();
    return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2
    };
}

function getAngleFromPoint(x, y) {
    const center = getTimerCenter();
    // atan2 returns angle from positive x-axis, we want 12 o'clock as 0
    // Add PI/2 to rotate so 12 o'clock is 0
    let angle = Math.atan2(y - center.y, x - center.x) + Math.PI / 2;
    // Normalize to 0 to 2*PI
    if (angle < 0) angle += 2 * Math.PI;
    return angle;
}

function updateTimerDisplay() {
    const mins = Math.floor(remainingSeconds / 60);
    const secs = remainingSeconds % 60;
    document.getElementById('timer-time').textContent =
        `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;

    // Band shows remaining time as fraction of maxDragSeconds (25 min)
    // The stroke has round caps that extend 4px beyond the stroke endpoints
    // We offset the start so the start cap begins just right of 12 o'clock
    const strokeCapSize = 4; // half of stroke-width (8)
    const gapHalf = 1; // half the gap at 12 o'clock

    // Start offset: push start cap to the right of 12 o'clock
    const startOffset = strokeCapSize + gapHalf;
    // End compensation: pull end cap back to align with ticks
    const endCompensation = strokeCapSize + gapHalf;

    const fraction = remainingSeconds / maxDragSeconds;
    // Subtract total offset from both ends
    let visibleLength = circumference * fraction - (startOffset + endCompensation);

    const timerProgress = document.getElementById('timer-progress');
    const endCap = document.getElementById('timer-end-cap');
    if (remainingSeconds <= 0 || visibleLength <= 0) {
        // Hide band completely when timer is at zero
        timerProgress.style.strokeDasharray = `0 ${circumference}`;
        timerProgress.style.strokeDashoffset = '0';
        endCap.style.display = 'none';
    } else {
        // Extend band to center of round cap (full diameter, not just radius)
        const bandLength = visibleLength + strokeCapSize * 2;
        timerProgress.style.strokeDasharray = `${bandLength} ${circumference}`;
        timerProgress.style.strokeDashoffset = startOffset;

        // Position the rounded end cap at the TIME position (not the extended band end)
        // In SVG coordinates (before CSS -90deg rotation), stroke starts at 3 o'clock (angle 0)
        const endPosition = startOffset + visibleLength;
        const endAngle = (endPosition / circumference) * 2 * Math.PI;
        const capX = 140 + 120 * Math.cos(endAngle);
        const capY = 140 + 120 * Math.sin(endAngle);
        endCap.setAttribute('cx', capX);
        endCap.setAttribute('cy', capY);
        endCap.style.display = '';
    }
    updatePipDisplay();
}

function startTimer() {
    timerState = 'running';
    isBreak = false;
    // Use dragged value if set, otherwise use preset
    if (remainingSeconds <= 0) {
        remainingSeconds = getSelectedDuration() * 60;
    }
    totalSeconds = remainingSeconds;
    document.getElementById('timer-status').textContent = 'Focus';
    document.getElementById('timer-progress').classList.remove('break');
    document.getElementById('timer-end-cap').classList.remove('break');
    document.getElementById('btn-start').style.display = 'none';
    document.getElementById('btn-pause').style.display = 'inline-block';
    document.getElementById('btn-stop').style.display = 'inline-block';
    document.getElementById('btn-discard').style.display = 'inline-block';
    if (settings.pip_timer_enabled && (!pipWindow || pipWindow.closed)) {
        openPipWindow();
    }

    timerInterval = setInterval(() => {
        if (remainingSeconds > 0) {
            remainingSeconds--;
            updateTimerDisplay();
        } else {
            clearInterval(timerInterval);
            stopTickSound();
            timerComplete();
        }
    }, 1000);
    startTickSound();
    updateTimerDisplay();
}

function getBreakDuration() {
    // Use long break every N pomodoros, unless always_use_short_break is set
    if (settings.always_use_short_break) {
        return settings.short_break_minutes;
    }
    if (pomodorosCompleted > 0 && pomodorosCompleted % settings.pomodoros_until_long_break === 0) {
        return settings.long_break_minutes;
    }
    return settings.short_break_minutes;
}

function isLongBreak() {
    if (settings.always_use_short_break) return false;
    return pomodorosCompleted > 0 && pomodorosCompleted % settings.pomodoros_until_long_break === 0;
}

function updateBreakInfo() {
    const breakProgressEl = document.getElementById('break-progress');
    const breakProgressBar = document.getElementById('break-progress-bar');
    const breakInfoEl = document.getElementById('break-info');

    // Hide everything if always using short breaks
    if (settings.always_use_short_break) {
        breakInfoEl.style.display = 'none';
        return;
    }

    breakInfoEl.style.display = '';
    const total = settings.pomodoros_until_long_break;
    const currentPosition = pomodorosCompleted % total;

    // Build clickable progress bar segments
    let barHtml = '';
    for (let i = 0; i < total; i++) {
        const isCurrent = i === currentPosition;
        const isFilled = i < currentPosition;
        const className = isCurrent ? 'segment current' : (isFilled ? 'segment filled' : 'segment');
        barHtml += `<div class="${className}" data-position="${i}"></div>`;
    }
    breakProgressBar.innerHTML = barHtml;

    // Add click handlers to segments
    breakProgressBar.querySelectorAll('.segment').forEach(seg => {
        seg.addEventListener('click', () => {
            const position = parseInt(seg.dataset.position);
            // Set pomodorosCompleted to match this position in the cycle
            const cycleBase = Math.floor(pomodorosCompleted / total) * total;
            pomodorosCompleted = cycleBase + position;
            updateBreakInfo();
            updateBreakButtonStyles();
        });
    });

    // Show text status - determined by position
    const isLastPomodoro = currentPosition === total - 1;
    if (isLastPomodoro) {
        breakProgressEl.textContent = 'Long break next';
    } else {
        const remaining = total - currentPosition;
        breakProgressEl.textContent = `${remaining} until long break`;
    }
}

function startBreak(manualDuration = null) {
    timerState = 'running';
    isBreak = true;
    const breakMinutes = manualDuration || getBreakDuration();
    const isLong = isLongBreak();
    updateBreakButtonStyles();
    totalSeconds = breakMinutes * 60;
    remainingSeconds = totalSeconds;
    document.getElementById('timer-status').textContent = isLong ? 'Long Break' : 'Break';
    document.getElementById('timer-progress').classList.add('break');
    document.getElementById('timer-end-cap').classList.add('break');
    document.getElementById('btn-start').style.display = 'none';
    document.getElementById('btn-pause').style.display = 'inline-block';
    document.getElementById('btn-stop').style.display = 'inline-block';
    document.getElementById('btn-discard').style.display = 'none';

    timerInterval = setInterval(() => {
        if (remainingSeconds > 0) {
            remainingSeconds--;
            updateTimerDisplay();
        } else {
            clearInterval(timerInterval);
            stopTickSound();
            breakComplete();
        }
    }, 1000);
    // Optionally play tick sound during breaks
    if (settings.tick_sound_during_breaks) {
        startTickSound();
    }
    updateTimerDisplay();
}

function pauseTimer() {
    timerState = 'paused';
    clearInterval(timerInterval);
    stopTickSound();
    const breakStatus = isLongBreak() ? 'Long Break Paused' : 'Break Paused';
    document.getElementById('timer-status').textContent = isBreak ? breakStatus : 'Paused';
    document.getElementById('btn-pause').style.display = 'none';
    document.getElementById('btn-resume').style.display = 'inline-block';
    updatePipDisplay();
}

function resumeTimer() {
    timerState = 'running';
    const breakStatus = isLongBreak() ? 'Long Break' : 'Break';
    document.getElementById('timer-status').textContent = isBreak ? breakStatus : 'Focus';
    document.getElementById('btn-resume').style.display = 'none';
    document.getElementById('btn-pause').style.display = 'inline-block';
    updatePipDisplay();

    timerInterval = setInterval(() => {
        if (remainingSeconds > 0) {
            remainingSeconds--;
            updateTimerDisplay();
        } else {
            clearInterval(timerInterval);
            stopTickSound();
            if (isBreak) {
                breakComplete();
            } else {
                timerComplete();
            }
        }
    }, 1000);
    if (!isBreak || settings.tick_sound_during_breaks) {
        startTickSound();
    }
}

async function stopTimer() {
    clearInterval(timerInterval);
    stopTickSound();
    if (isBreak) {
        // Just reset if stopping during a break
        resetTimer();
    } else {
        // Auto-save with the inline form values
        const saved = await savePomodoro();
        if (saved) {
            resetTimer();
        }
    }
}

async function timerComplete() {
    // Store last pomodoro details for auto-start
    lastPomodoro = {
        type: document.getElementById('timer-pomo-type').value,
        name: document.getElementById('timer-pomo-name').value.trim(),
        notes: document.getElementById('timer-pomo-notes').value.trim() || null
    };

    // Play bell sound
    if (settings.bell_at_pomodoro_end) {
        playBellSound();
    }

    // Increment pomodoro count for long break logic
    pomodorosCompleted++;
    updateBreakInfo();

    const breakType = isLongBreak() ? 'long break' : 'break';

    // Play notification
    if (Notification.permission === 'granted') {
        new Notification('Pomodoro Complete!', { body: `Great work! Time for a ${breakType}.` });
    }
    // Auto-save with the inline form values
    await savePomodoro();
    sessionCount++;
    // Start break automatically
    startBreak();
}

function breakComplete() {
    // Play bell sound
    if (settings.bell_at_break_end) {
        playBellSound();
    }

    // Play notification
    if (Notification.permission === 'granted') {
        new Notification('Break Complete!', { body: settings.auto_start_after_break ? 'Starting next pomodoro...' : 'Ready for the next pomodoro?' });
    }

    if (settings.auto_start_after_break && lastPomodoro.type) {
        // Restore last pomodoro values
        document.getElementById('timer-pomo-type').value = lastPomodoro.type;
        document.getElementById('timer-pomo-name').value = lastPomodoro.name || '';
        document.getElementById('timer-pomo-notes').value = lastPomodoro.notes || '';
        // Auto-start next pomodoro
        startTimer();
    } else {
        resetTimer();
    }
}

function resetTimer() {
    timerState = 'idle';
    isBreak = false;
    remainingSeconds = getSelectedDuration() * 60;
    totalSeconds = remainingSeconds;
    document.getElementById('timer-status').textContent = 'Ready';
    document.getElementById('timer-progress').classList.remove('break');
    document.getElementById('timer-end-cap').classList.remove('break');
    document.getElementById('btn-start').style.display = 'inline-block';
    document.getElementById('btn-pause').style.display = 'none';
    document.getElementById('btn-resume').style.display = 'none';
    document.getElementById('btn-stop').style.display = 'none';
    document.getElementById('btn-discard').style.display = 'none';
    updateTimerDisplay();
    updateBreakInfo();
    if (pipWindow && !pipWindow.closed) pipWindow.close();
}

async function savePomodoro() {
    const name = document.getElementById('timer-pomo-name').value.trim();

    const typeValue = document.getElementById('timer-pomo-type').value;
    const { type: resolvedType, linked_todo_id } = parseTypeValue(typeValue);
    await Storage.createPomodoro({
        name,
        type: resolvedType,
        duration_minutes: Math.round(totalSeconds / 60),
        notes: document.getElementById('timer-pomo-notes').value.trim() || null,
        linked_todo_id
    });

    // Keep fields visible during break (stored in lastPomodoro for auto-start)
    loadWeeklyOverview(); // Refresh weekly view
    updateLocalPomodoroCount();
    if (authStatus.logged_in) updateGooglePomodoroCount();
    return true;
}

function clearTimerFields() {
    document.getElementById('timer-pomo-name').value = '';
    document.getElementById('timer-pomo-notes').value = '';
}

document.getElementById('btn-start').addEventListener('click', startTimer);
document.getElementById('btn-pause').addEventListener('click', pauseTimer);
document.getElementById('btn-resume').addEventListener('click', resumeTimer);
document.getElementById('btn-stop').addEventListener('click', stopTimer);
document.getElementById('btn-discard').addEventListener('click', discardTimer);

function discardTimer() {
    clearInterval(timerInterval);
    stopTickSound();
    resetTimer();
}

// Picture-in-Picture pop-out timer
function togglePipWindow() {
    if (pipWindow && !pipWindow.closed) {
        pipWindow.close();
    } else {
        openPipWindow();
    }
}

async function openPipWindow() {
    if (!('documentPictureInPicture' in window)) return;
    if (pipWindow && !pipWindow.closed) return;
    try {
        pipWindow = await documentPictureInPicture.requestWindow({
            width: 192,
            height: 42
        });
        const timeText = document.getElementById('timer-time').textContent;
        const statusText = document.getElementById('timer-status').textContent;
        const isBreakNow = isBreak;
        const textColor = isBreakNow ? '#4ecca3' : '#eaeaea';
        pipWindow.document.write(`
            <html>
            <head><title>Acquacotta</title></head>
            <body style="margin:0;display:flex;align-items:center;justify-content:space-evenly;height:100vh;background:#1a1a2e;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;flex-direction:row;overflow:hidden;">
                <div id="pip-time" style="font-size:min(22vw, 85vh);font-weight:700;font-variant-numeric:tabular-nums;color:${textColor};line-height:1;">${timeText}</div>
                <div id="pip-status" style="color:#a0a0a0;text-transform:uppercase;letter-spacing:0.05em;font-size:min(8vw, 40vh);">${statusText}</div>
            </body>
            </html>
        `);
        pipWindow.document.close();
        document.getElementById('btn-pip').classList.add('active');
        pipWindow.addEventListener('pagehide', () => {
            pipWindow = null;
            document.getElementById('btn-pip').classList.remove('active');
        });
    } catch (e) {
        console.warn('PiP open failed:', e);
    }
}

function updatePipDisplay() {
    if (!pipWindow || pipWindow.closed) {
        if (pipWindow) {
            pipWindow = null;
            document.getElementById('btn-pip').classList.remove('active');
        }
        return;
    }
    try {
        const timeEl = pipWindow.document.getElementById('pip-time');
        const statusEl = pipWindow.document.getElementById('pip-status');
        if (timeEl) {
            timeEl.textContent = document.getElementById('timer-time').textContent;
            timeEl.style.color = isBreak ? '#4ecca3' : '#eaeaea';
        }
        if (statusEl) {
            statusEl.textContent = document.getElementById('timer-status').textContent;
        }
    } catch (e) {
        pipWindow = null;
        document.getElementById('btn-pip').classList.remove('active');
    }
}

function updatePipButtonVisibility() {
    const btn = document.getElementById('btn-pip');
    if ('documentPictureInPicture' in window && settings.pip_timer_enabled) {
        btn.style.display = 'flex';
    } else {
        btn.style.display = 'none';
        if (pipWindow && !pipWindow.closed) pipWindow.close();
    }
}

// Break preset buttons - set pomodoro position
document.getElementById('btn-short-break').addEventListener('click', () => {
    const total = settings.pomodoros_until_long_break;
    const cycleBase = Math.floor(pomodorosCompleted / total) * total;
    pomodorosCompleted = cycleBase; // Set to first pomodoro (position 0)
    updateBreakButtonStyles();
    updateBreakInfo();
});
document.getElementById('btn-long-break').addEventListener('click', () => {
    const total = settings.pomodoros_until_long_break;
    const cycleBase = Math.floor(pomodorosCompleted / total) * total;
    pomodorosCompleted = cycleBase + total - 1; // Set to last pomodoro
    updateBreakButtonStyles();
    updateBreakInfo();
});

function updateBreakButtonStyles() {
    const shortBtn = document.getElementById('btn-short-break');
    const longBtn = document.getElementById('btn-long-break');
    const total = settings.pomodoros_until_long_break;
    const currentPosition = pomodorosCompleted % total;
    const isLastPomodoro = currentPosition === total - 1;

    // Auto-select break button based on position
    shortBtn.classList.toggle('active', !isLastPomodoro);
    longBtn.classList.toggle('active', isLastPomodoro);

    shortBtn.textContent = settings.short_break_minutes;
    longBtn.textContent = settings.long_break_minutes;
}

// Drag handlers for slidable timer
function handleTimerDragStart(e) {
    e.preventDefault();
    e.stopPropagation();
    isDragging = true;

    // Set time based on click position immediately, with snap
    const currentAngle = getAngleFromPoint(e.clientX, e.clientY);
    let newSeconds = (currentAngle / (2 * Math.PI)) * maxDragSeconds;
    newSeconds = Math.max(0, Math.min(maxDragSeconds, newSeconds));

    // Apply snap interval during drag
    const snapInterval = settings.timer_snap_interval || 60;
    if (snapInterval > 1) {
        newSeconds = Math.round(newSeconds / snapInterval) * snapInterval;
    } else {
        newSeconds = Math.round(newSeconds);
    }

    remainingSeconds = newSeconds;
    if (timerState === 'idle') {
        totalSeconds = remainingSeconds;
    }
    updateTimerDisplay();

    // Set pointer capture for reliable tracking
    if (e.target.setPointerCapture) {
        e.target.setPointerCapture(e.pointerId);
    }

    // Change cursor to grabbing
    document.body.style.cursor = 'grabbing';
}

function handleTimerDragMove(e) {
    if (!isDragging) return;

    // Get the current angle from 12 o'clock (0 to 2*PI, clockwise)
    const currentAngle = getAngleFromPoint(e.clientX, e.clientY);

    // Direct mapping: angle position = time remaining
    // Clockwise from 12 o'clock = more time
    // Full circle (2*PI) = maxDragSeconds (25 minutes)
    let newSeconds = (currentAngle / (2 * Math.PI)) * maxDragSeconds;

    // Clamp to valid range
    newSeconds = Math.max(0, Math.min(maxDragSeconds, newSeconds));

    // Apply snap interval during drag
    const snapInterval = settings.timer_snap_interval || 60;
    if (snapInterval > 1) {
        newSeconds = Math.round(newSeconds / snapInterval) * snapInterval;
    } else {
        newSeconds = Math.round(newSeconds);
    }

    remainingSeconds = newSeconds;

    // While idle, a drag sets the length; running, it only moves the time left
    if (timerState === 'idle') {
        totalSeconds = remainingSeconds;
    }

    updateTimerDisplay();

    // If dragged to zero while running, trigger completion
    if (remainingSeconds <= 0 && timerState === 'running') {
        isDragging = false;
        document.body.style.cursor = '';
        clearInterval(timerInterval);
        stopTickSound();
        if (isBreak) {
            breakComplete();
        } else {
            timerComplete();
        }
    }
}

function handleTimerDragEnd(e) {
    if (!isDragging) return;
    isDragging = false;

    // Snap to configured interval
    const snapInterval = settings.timer_snap_interval || 60;
    if (snapInterval > 1) {
        remainingSeconds = Math.round(remainingSeconds / snapInterval) * snapInterval;
    }
    if (timerState === 'idle') {
        totalSeconds = remainingSeconds;
    }
    updateTimerDisplay();

    // Release pointer capture
    if (e.target.releasePointerCapture) {
        e.target.releasePointerCapture(e.pointerId);
    }

    // Reset cursor
    document.body.style.cursor = '';
}

// Attach drag event listeners to timer display area
const timerDisplay = document.querySelector('.timer-display');
if (timerDisplay) {
    timerDisplay.addEventListener('pointerdown', handleTimerDragStart);
    document.addEventListener('pointermove', handleTimerDragMove);
    document.addEventListener('pointerup', handleTimerDragEnd);
    document.addEventListener('pointercancel', handleTimerDragEnd);
}

// Duration preset buttons
function updatePresetButtons() {
    document.querySelectorAll('#duration-presets button').forEach(btn => {
        const preset = parseInt(btn.dataset.preset);
        const minutes = settings[`timer_preset_${preset}`];
        btn.textContent = minutes;
        if (preset === selectedPreset) {
            btn.classList.add('active');
        } else {
            btn.classList.remove('active');
        }
    });
}

function updateNotesFieldVisibility() {
    const notesField = document.getElementById('timer-pomo-notes');
    if (notesField) {
        notesField.style.display = settings.show_notes_field ? 'block' : 'none';
    }
}

function updateTimerTicksVisibility() {
    const timerTicks = document.getElementById('timer-ticks');
    if (timerTicks) {
        timerTicks.style.display = settings.show_timer_ticks ? 'block' : 'none';
    }
}

function getSelectedDuration() {
    return settings[`timer_preset_${selectedPreset}`];
}

document.querySelectorAll('#duration-presets button').forEach(btn => {
    btn.addEventListener('click', () => {
        if (timerState !== 'idle') return; // Don't change duration while timer is running
        document.querySelectorAll('#duration-presets button').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        selectedPreset = parseInt(btn.dataset.preset);
        const minutes = getSelectedDuration();
        remainingSeconds = minutes * 60;
        totalSeconds = remainingSeconds;
        updateTimerDisplay();
    });
});
