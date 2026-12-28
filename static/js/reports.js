// The Reports tab.

// Report state
let currentPeriod = 'week';
let currentDate = new Date().toLocaleDateString('en-CA');
let typeChart = null;
let dailyChart = null;

// Reports
document.querySelectorAll('.period-selector button').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.period-selector button').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentPeriod = btn.dataset.period;
        setRoute('reports', currentPeriod);
        loadReport();
    });
});

// #reports/<day|week|month>
ROUTES.reports = {
    current: () => [currentPeriod],
    tabs: ['day', 'week', 'month'],
    restore: (period) => {
        currentPeriod = period;
        document.querySelectorAll('.period-selector button').forEach(b => b.classList.toggle('active', b.dataset.period === period));
    },
};
document.querySelectorAll('.period-selector button').forEach(btn => {
    ROUTES.reports[btn.dataset.period] = () => btn.click();
});

function navigatePeriod(dir) {
    const d = new Date(currentDate + 'T00:00:00');  // local midnight, not UTC
    if (currentPeriod === 'day') d.setDate(d.getDate() + dir);
    else if (currentPeriod === 'week') d.setDate(d.getDate() + dir * 7);
    else d.setMonth(d.getMonth() + dir);
    currentDate = d.toLocaleDateString('en-CA');
    loadReport();
}

function goToCurrentPeriod() {
    currentDate = AcquacottaUtils.getTodayString(appTimezone);
    loadReport();
}

let reportToken = 0;  // only the newest of overlapping loads draws the charts

async function loadReport() {
    const token = ++reportToken;
    const dateRange = AcquacottaUtils.getDateRange(currentPeriod, currentDate, appTimezone);
    const data = await Storage.getReport(currentPeriod, currentDate, appTimezone);
    if (token !== reportToken) return;

    document.getElementById('report-count').textContent = data.total_pomodoros;
    const hours = Math.floor(data.total_minutes / 60);
    const mins = data.total_minutes % 60;
    document.getElementById('report-time').textContent = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
    document.getElementById('report-avg').textContent = data.total_pomodoros > 0
        ? Math.round(data.total_minutes / data.total_pomodoros) + 'm' : '0m';

    const d = new Date(currentDate + 'T00:00:00');
    let label = '';
    if (currentPeriod === 'day') {
        label = d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
    } else if (currentPeriod === 'week') {
        const start = new Date(d);
        start.setDate(d.getDate() - d.getDay());
        const end = new Date(start);
        end.setDate(start.getDate() + 6);
        label = `${start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} - ${end.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
    } else {
        label = d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    }
    document.getElementById('period-label').textContent = label;

    // Type chart
    const typeLabels = Object.keys(data.by_type).filter(k => data.by_type[k] > 0);
    const typeData = typeLabels.map(k => data.by_type[k]);
    const typeColors = typeLabels.map(k => TYPE_COLORS[k] || '#6b7280');

    if (typeChart) typeChart.destroy();
    const reportTotal = typeData.reduce((a, b) => a + b, 0);
    typeChart = new Chart(document.getElementById('chart-type'), {
        type: 'pie',
        data: {
            labels: typeLabels,
            datasets: [{
                data: typeData,
                backgroundColor: typeColors,
                borderWidth: 2,
                borderColor: 'var(--bg-secondary)'
            }]
        },
        plugins: [ChartDataLabels],
        options: {
            responsive: true,
            maintainAspectRatio: false,
            layout: {
                padding: 50
            },
            plugins: {
                legend: {
                    display: false
                },
                datalabels: {
                    color: (ctx) => typeColors[ctx.dataIndex] || '#fff',
                    font: {
                        weight: 'bold',
                        size: 11
                    },
                    formatter: (value, ctx) => {
                        // Show label with minute count
                        return `${ctx.chart.data.labels[ctx.dataIndex]}: ${value}`;
                    },
                    anchor: 'end',
                    align: 'end',
                    offset: 8,
                    textAlign: 'center',
                    clamp: true
                },
                tooltip: {
                    callbacks: {
                        label: (ctx) => {
                            const label = ctx.label || '';
                            const value = ctx.raw;
                            const percentage = Math.round((value / reportTotal) * 100);
                            return `${label}: ${value} (${percentage}%)`;
                        }
                    }
                }
            }
        }
    });

    // Daily chart - stacked by type

    // For monthly view, use diagonal labels; for day/week, use stacked labels
    const isMonthly = currentPeriod === 'month';
    const chartLabels = data.daily_totals.map(d => {
        const dt = new Date(d.date + 'T00:00:00');
        const dayName = dt.toLocaleDateString(undefined, { weekday: 'short' });
        const dateStr = formatDate(createDateInTimezone(d.date, '12:00', appTimezone));
        if (isMonthly) {
            return `${dayName} ${dateStr}`;
        }
        return [dayName, dateStr];
    });

    // Fetch raw pomodoros for this period to build stacked chart
    const pomos = await Storage.getPomodoros(dateRange.start, dateRange.end);
    if (token !== reportToken) return;

    // Get all unique types that have data
    const typesInPeriod = [...new Set(pomos.map(p => p.type))];

    // Helper to get first word of a label (for space-constrained display)
    const getFirstWord = (label) => label.split(/[\s\/\-_]+/)[0];

    // Build datasets for each type
    const datasets = typesInPeriod.map(type => {
        const color = TYPE_COLORS[type] || '#6b7280';
        return {
            label: type,
            shortLabel: getFirstWord(type),  // First word for limited space
            data: data.daily_totals.map(d => {
                // Sum minutes for this type on this day (use the app timezone's date, not UTC prefix)
                return pomos
                    .filter(p => p.type === type && new Date(p.start_time).toLocaleDateString('en-CA', { timeZone: appTimezone }) === d.date)
                    .reduce((sum, p) => sum + p.duration_minutes, 0);
            }),
            backgroundColor: color + 'B3', // Add transparency
            borderColor: color,
            borderWidth: 1
        };
    });

    // Destroy right before drawing, with no await in between, so overlapping
    // loads can't leave a chart on the canvas.
    if (dailyChart) dailyChart.destroy();
    dailyChart = new Chart(document.getElementById('chart-daily'), {
        type: 'bar',
        data: {
            labels: chartLabels,
            datasets: datasets
        },
        plugins: [ChartDataLabels],
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    display: false
                },
                tooltip: {
                    callbacks: {
                        // Show full type name in tooltip
                        label: (ctx) => `${ctx.dataset.label}: ${ctx.raw} min`
                    }
                },
                datalabels: {
                    display: false
                },
                annotation: {
                    annotations: {
                        goalLine: {
                            type: 'line',
                            yMin: settings.daily_minutes_goal || 300,
                            yMax: settings.daily_minutes_goal || 300,
                            borderColor: '#e94560',
                            borderWidth: 2,
                            borderDash: [5, 5],
                            label: {
                                display: true,
                                content: 'Goal',
                                position: 'end',
                                backgroundColor: 'transparent',
                                color: '#e94560',
                                font: { size: 10 }
                            }
                        }
                    }
                }
            },
            scales: {
                x: {
                    stacked: true,
                    ticks: {
                        color: '#a0a0a0',
                        maxRotation: isMonthly ? 45 : 0,
                        minRotation: isMonthly ? 45 : 0,
                        autoSkip: false,
                        font: {
                            size: isMonthly ? 9 : 12
                        }
                    },
                    grid: { color: '#1a1a2e' }
                },
                y: {
                    stacked: true,
                    ticks: { color: '#a0a0a0' },
                    grid: { color: '#1a1a2e' }
                }
            }
        }
    });
}
