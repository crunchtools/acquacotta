// Accessibility: keyboard use, focus and screen-reader announcements.

// Arrow key navigation within tablist (roving tabindex managed by click handlers above)
(function() {
    // Looked up per keypress: the user can reorder tabs and plugins hide theirs.
    const visibleTabs = () => Array.from(document.querySelectorAll('nav[role="tablist"] [role="tab"]'))
        .filter(t => t.style.display !== 'none');
    document.querySelectorAll('nav[role="tablist"] [role="tab"]').forEach(tab => {
        tab.addEventListener('keydown', (e) => {
            const tabs = visibleTabs();
            const current = tabs.indexOf(e.currentTarget);
            if (current === -1) return;
            let next = -1;
            if (e.key === 'ArrowRight') {
                next = (current + 1) % tabs.length;
            } else if (e.key === 'ArrowLeft') {
                next = (current - 1 + tabs.length) % tabs.length;
            } else if (e.key === 'ArrowDown') {
                // Move focus into the associated tabpanel
                e.preventDefault();
                const panelId = e.currentTarget.getAttribute('aria-controls');
                const panel = document.getElementById(panelId);
                if (panel) {
                    const firstFocusable = panel.querySelector('button, [href], input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])');
                    if (firstFocusable) firstFocusable.focus();
                }
                return;
            } else if (e.key === 'Home') {
                next = 0;
            } else if (e.key === 'End') {
                next = tabs.length - 1;
            }
            if (next !== -1) {
                e.preventDefault();
                tabs[next].focus();
                tabs[next].click();
            }
        });
    });
})();

// Modal focus management and focus trapping
(function() {
    let lastFocusedElement = null;

    function getFocusableElements(modal) {
        return modal.querySelectorAll(
            'button, [href], input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])'
        );
    }

    function trapFocus(e) {
        const activeModal = document.querySelector('.modal-overlay.active');
        if (!activeModal) return;
        const focusable = getFocusableElements(activeModal);
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (e.key === 'Tab') {
            if (e.shiftKey) {
                if (document.activeElement === first) {
                    e.preventDefault();
                    last.focus();
                }
            } else {
                if (document.activeElement === last) {
                    e.preventDefault();
                    first.focus();
                }
            }
        }
    }

    // Escape is the open modal's Cancel. A modal without one (a choice the
    // user has to make) ignores it.
    function handleModalEscape(e) {
        if (e.key === 'Escape') {
            const cancel = document.querySelector('.modal-overlay.active .modal-actions [data-cancel]');
            if (cancel) {
                cancel.click();
                if (lastFocusedElement) {
                    lastFocusedElement.focus();
                    lastFocusedElement = null;
                }
            }
        }
    }

    document.addEventListener('keydown', trapFocus);
    document.addEventListener('keydown', handleModalEscape);

    // The dialogs' own show functions don't move focus, so wrap them
    const origShowAddModal = window.showAddModal;
    window.showAddModal = function() {
        lastFocusedElement = document.activeElement;
        origShowAddModal.apply(this, arguments);
        setTimeout(() => {
            const modal = document.getElementById('add-modal');
            const first = modal.querySelector('input, select, button');
            if (first) first.focus();
        }, 100);
    };

    const origShowAddModalForDate = window.showAddModalForDate;
    window.showAddModalForDate = function() {
        lastFocusedElement = document.activeElement;
        origShowAddModalForDate.apply(this, arguments);
        setTimeout(() => {
            const modal = document.getElementById('add-modal');
            const first = modal.querySelector('input, select, button');
            if (first) first.focus();
        }, 100);
    };

    const origShowEditModal = window.showEditModal;
    window.showEditModal = async function() {
        lastFocusedElement = document.activeElement;
        await origShowEditModal.apply(this, arguments);
        setTimeout(() => {
            const modal = document.getElementById('edit-modal');
            const first = modal.querySelector('input:not([type="hidden"]), select, button');
            if (first) first.focus();
        }, 100);
    };

    // Restore focus on modal hide
    const origHideAddModal = window.hideAddModal;
    window.hideAddModal = function() {
        origHideAddModal.apply(this, arguments);
        if (lastFocusedElement) {
            lastFocusedElement.focus();
            lastFocusedElement = null;
        }
    };

    const origHideEditModal = window.hideEditModal;
    window.hideEditModal = function() {
        origHideEditModal.apply(this, arguments);
        if (lastFocusedElement) {
            lastFocusedElement.focus();
            lastFocusedElement = null;
        }
    };
})();

// Timer status announcements (announce state changes, not every tick)
(function() {
    const origStartTimer = window.startTimer;
    window.startTimer = function() {
        origStartTimer.apply(this, arguments);
        announceStatus('Timer started');
    };

    const origPauseTimer = window.pauseTimer;
    window.pauseTimer = function() {
        origPauseTimer.apply(this, arguments);
        announceStatus('Timer paused');
    };

    const origResumeTimer = window.resumeTimer;
    window.resumeTimer = function() {
        origResumeTimer.apply(this, arguments);
        announceStatus('Timer resumed');
    };

    const origStopTimer = window.stopTimer;
    window.stopTimer = async function() {
        await origStopTimer.apply(this, arguments);
        announceStatus('Timer stopped, pomodoro logged');
    };

    const origDiscardTimer = window.discardTimer;
    window.discardTimer = function() {
        origDiscardTimer.apply(this, arguments);
        announceStatus('Timer discarded');
    };
})();

// Keyboard support for timer dial (arrow keys to adjust time)
(function() {
    const timerDisplay = document.querySelector('.timer-display');
    if (timerDisplay) {
        timerDisplay.setAttribute('tabindex', '0');
        timerDisplay.setAttribute('role', 'slider');
        timerDisplay.setAttribute('aria-label', 'Timer duration');
        timerDisplay.setAttribute('aria-valuemin', '0');
        timerDisplay.setAttribute('aria-valuemax', '60');
        timerDisplay.setAttribute('aria-valuenow', '25');
        timerDisplay.setAttribute('aria-valuetext', '25 minutes');

        timerDisplay.addEventListener('keydown', (e) => {
            if (typeof timerState !== 'undefined' && timerState !== 'idle') return;
            const step = 60; // 1 minute in seconds
            if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
                e.preventDefault();
                remainingSeconds = Math.min((remainingSeconds || 0) + step, 60 * 60);
                totalSeconds = remainingSeconds;
                updateTimerDisplay();
                const mins = Math.ceil(remainingSeconds / 60);
                timerDisplay.setAttribute('aria-valuenow', mins);
                timerDisplay.setAttribute('aria-valuetext', mins + ' minutes');
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
                e.preventDefault();
                remainingSeconds = Math.max((remainingSeconds || 0) - step, 60);
                totalSeconds = remainingSeconds;
                updateTimerDisplay();
                const mins = Math.ceil(remainingSeconds / 60);
                timerDisplay.setAttribute('aria-valuenow', mins);
                timerDisplay.setAttribute('aria-valuetext', mins + ' minutes');
            }
        });
    }
})();
