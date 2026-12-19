import React, { useState, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from 'framer-motion';
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Plus,
  Clock,
  MapPin,
  Users,
  Loader2,
  X,
  LayoutGrid,
  BarChartHorizontal,
  CloudRain,
  Sun,
  Cloud,
  Wind
} from 'lucide-react';
import { useFirestoreCollection } from '../hooks/useFirestoreCollection';
import { useProject } from '../contexts/ProjectContext';
import { useSubscription } from '../contexts/SubscriptionContext';
import { format, startOfMonth, endOfMonth, eachDayOfInterval, isSameMonth, isSameDay, addMonths, subMonths, differenceInDays, addDays } from 'date-fns';
import {
  loadProjectWeather,
  type ForecastApiDay,
  type ForecastSource,
} from '../services/projectWeatherClient';
import {
  type CalendarEventType,
  createCalendarDateFormatters,
  getCalendarEventTypeTranslation,
  parseCalendarDate,
} from '../components/calendar/calendarPresentation';

import { AddEventModal } from '../components/calendar/AddEventModal';
import { EventDetailsModal } from '../components/calendar/EventDetailsModal';
import { ExternalEventsPanel } from '../components/external-events/ExternalEventsPanel';
import { ClimatePlanAdjustment } from '../components/climateAware/ClimatePlanAdjustment';
import type { ScheduledTask, WeatherConditions } from '../services/climateAwareScheduling/climateAwareScheduling';
import { logger } from '../utils/logger';

interface Event {
  id: string;
  title: string;
  description: string;
  date: string;
  time: string;
  location: string;
  type: CalendarEventType;
  projectId: string;
  endDate?: string; // Added for Gantt
  progress?: number; // Added for Gantt
}

/**
 * Parse the leading hour (`0..23`) from a calendar `HH:mm` time string.
 * Avoids `parseInt(...) || 8` which coerced midnight (`'00:30'` → `0`) into `8`.
 */
export function parseScheduledHour(time?: string): number {
  const hourToken = time?.split(':')[0]?.trim();
  if (!hourToken) return 8;
  const hh = Number(hourToken);
  return Number.isFinite(hh) && hh >= 0 && hh <= 23 ? Math.floor(hh) : 8;
}

export function Calendar() {
  const { t, i18n } = useTranslation();
  const dateFormatters = useMemo(
    () => createCalendarDateFormatters(i18n.resolvedLanguage ?? i18n.language),
    [i18n.language, i18n.resolvedLanguage],
  );
  const eventTypeLabel = (type: string) => {
    const translation = getCalendarEventTypeTranslation(type);
    return translation ? t(translation.key, translation.defaultValue) : type;
  };
  const { selectedProject } = useProject();
  const weatherProjectId = selectedProject?.id;
  const weatherProjectLat = selectedProject?.coordinates?.lat;
  const weatherProjectLng = selectedProject?.coordinates?.lng;
  const { totalWorkers, plan } = useSubscription();
  const [currentDate, setCurrentDate] = useState(new Date());
  const [isAdding, setIsAdding] = useState(false);
  const [selectedEvent, setSelectedEvent] = useState<Event | null>(null);
  const [viewMode, setViewMode] = useState<'calendar' | 'gantt'>('calendar');
  const [weatherData, setWeatherData] = useState<any>(null);
  // ── Round 18 (R6): real multi-day forecast, no Math.random fabrication ──
  // Days +1 and +2 used to be `weatherData.temp ± Math.random()` which is a
  // lie dressed up as a forecast. We now fetch the existing
  // /api/environment/forecast endpoint (powered by environmentBackend.getForecast)
  // and render an honest "Pronóstico no disponible" placeholder when the API
  // key is missing or the request fails.
  const [forecastApi, setForecastApi] = useState<ForecastApiDay[] | null>(null);
  const [forecastSource, setForecastSource] = useState<ForecastSource | undefined>();
  const [forecastLoading, setForecastLoading] = useState(true);
  const [forecastAvailable, setForecastAvailable] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const loadWeather = async () => {
      setForecastLoading(true);
      try {
        if (!weatherProjectId) {
          if (!cancelled) {
            setWeatherData(null);
            setForecastApi(null);
            setForecastSource(undefined);
            setForecastAvailable(false);
          }
          return;
        }

        const result = await loadProjectWeather({
          id: weatherProjectId,
          coordinates:
            typeof weatherProjectLat === 'number' && typeof weatherProjectLng === 'number'
              ? { lat: weatherProjectLat, lng: weatherProjectLng }
              : undefined,
        });
        if (!cancelled) {
          setWeatherData(result.current?.unavailable ? null : result.current);
          setForecastApi(result.forecast);
          setForecastSource(result.source);
          setForecastAvailable(result.available);
        }
      } catch (error) {
        logger.error('Failed to load project weather', error);
        if (!cancelled) {
          setWeatherData(null);
          setForecastApi(null);
          setForecastSource(undefined);
          setForecastAvailable(false);
        }
      } finally {
        if (!cancelled) setForecastLoading(false);
      }
    };
    loadWeather();
    return () => {
      cancelled = true;
    };
  }, [
    weatherProjectId,
    weatherProjectLat,
    weatherProjectLng,
  ]);

  const forecastAgeMinutes = useMemo(() => {
    if (!forecastSource?.fetchedAt) return null;
    const fetchedAt = Date.parse(forecastSource.fetchedAt);
    if (!Number.isFinite(fetchedAt)) return null;
    return Math.max(0, Math.floor((Date.now() - fetchedAt) / 60_000));
  }, [forecastSource?.fetchedAt]);

  // Map a ClimateForecastDay-style conditionCode to the Calendar widget's
  // icon/color/bg/condition-string tuple. Kept inline since this is the only
  // consumer; a shared helper would be over-engineering.
  const styleForCondition = (
    code: ForecastApiDay['conditionCode'],
    temp: number | undefined,
  ) => {
    switch (code) {
      case 'rainy':
        return { icon: CloudRain, color: 'text-blue-500', bg: 'bg-blue-50 dark:bg-blue-500/10', condition: t('calendar.weather.rainy') };
      case 'stormy':
        return { icon: CloudRain, color: 'text-indigo-500', bg: 'bg-indigo-50 dark:bg-indigo-500/10', condition: t('calendar.weather.stormy') };
      case 'snow':
        return { icon: CloudRain, color: 'text-cyan-500', bg: 'bg-cyan-50 dark:bg-cyan-500/10', condition: t('calendar.weather.snow') };
      case 'windy':
        return { icon: Wind, color: 'text-amber-500', bg: 'bg-amber-50 dark:bg-amber-500/10', condition: t('calendar.weather.windy') };
      case 'extreme-heat':
        return { icon: Sun, color: 'text-amber-500', bg: 'bg-amber-50 dark:bg-amber-500/10', condition: t('calendar.weather.extreme_heat') };
      case 'cold-snap':
        return { icon: Cloud, color: 'text-blue-500', bg: 'bg-blue-50 dark:bg-blue-500/10', condition: t('calendar.weather.cold_snap') };
      case 'sunny':
      default: {
        const hot = typeof temp === 'number' && temp > 25;
        return {
          icon: hot ? Sun : Cloud,
          color: hot ? 'text-amber-500' : 'text-zinc-500',
          bg: hot ? 'bg-amber-50 dark:bg-amber-500/10' : 'bg-zinc-50 dark:bg-zinc-500/10',
          condition: t('calendar.weather.sunny'),
        };
      }
    }
  };

  // Generate forecast based on current weather + multi-day API forecast.
  const getForecast = () => {
    const today = new Date();
    const offsets = [0, 1, 2] as const;

    return offsets.map((offset) => {
      const date = addDays(today, offset);

      // "Hoy" stays bound to the current-weather widget: it's the only source
      // we have for the live condition string ("nubes dispersas", etc.).
      if (offset === 0) {
        if (!weatherData) {
          return {
            date,
            temp: '--°C',
            condition: t('calendar.weather.loading'),
            icon: Cloud,
            color: 'text-zinc-500',
            bg: 'bg-zinc-50 dark:bg-zinc-500/10',
            alert: false,
          };
        }
        return {
          date,
          temp: `${weatherData.temp}°C`,
          condition: weatherData.condition,
          icon: weatherData.temp < 0 ? CloudRain : (weatherData.temp > 25 ? Sun : Cloud),
          color: weatherData.temp > 25 ? 'text-amber-500' : 'text-blue-500',
          bg: weatherData.temp > 25 ? 'bg-amber-50 dark:bg-amber-500/10' : 'bg-blue-50 dark:bg-blue-500/10',
          alert: false,
        };
      }

      // Days +1 / +2: real forecast or honest empty state.
      if (forecastLoading) {
        return {
          date,
          temp: '--°C',
          condition: t('calendar.weather.loading'),
          icon: Cloud,
          color: 'text-zinc-500',
          bg: 'bg-zinc-50 dark:bg-zinc-500/10',
          alert: false,
        };
      }

      if (!forecastAvailable || !forecastApi) {
        return {
          date,
          temp: '—°C',
          condition: t('calendar.weather.forecast_unavailable'),
          icon: Cloud,
          color: 'text-zinc-500',
          bg: 'bg-zinc-50 dark:bg-zinc-500/10',
          alert: false,
        };
      }

      // The API returns days starting from "today" (UTC midnight). Pick the
      // entry at the matching offset; when it's missing (short response) we
      // also surface the honest empty placeholder.
      const apiDay = forecastApi[offset];
      if (!apiDay || typeof apiDay.temperatureC !== 'number') {
        return {
          date,
          temp: '—°C',
          condition: t('calendar.weather.forecast_unavailable'),
          icon: Cloud,
          color: 'text-zinc-500',
          bg: 'bg-zinc-50 dark:bg-zinc-500/10',
          alert: false,
        };
      }

      const style = styleForCondition(apiDay.conditionCode, apiDay.temperatureC);
      return {
        date,
        temp: `${Math.round(apiDay.temperatureC)}°C`,
        condition: style.condition,
        icon: style.icon,
        color: style.color,
        bg: style.bg,
        alert: typeof apiDay.windKmh === 'number' && apiDay.windKmh > 40,
      };
    });
  };

  const { data: events, loading } = useFirestoreCollection<Event>(
    selectedProject ? `projects/${selectedProject.id}/events` : null
  );

  const monthStart = startOfMonth(currentDate);
  const monthEnd = endOfMonth(currentDate);
  const days = eachDayOfInterval({ start: monthStart, end: monthEnd });

  const nextMonth = () => setCurrentDate(addMonths(currentDate, 1));
  const prevMonth = () => setCurrentDate(subMonths(currentDate, 1));

  // Generate legal obligations based on worker count.
  // NOTE: SUSESO/ACHS/IST/Mutual/ONEMI/SAMU/CITUC and Chilean legal references
  // (DS 54, DS 44/2024, Comité Paritario) are proper nouns and stay untranslated.
  const legalObligations = React.useMemo(() => {
    const obligations: Event[] = [];
    if (totalWorkers >= 25) {
      // Add monthly Comité Paritario meeting
      const meetingDate = new Date(currentDate.getFullYear(), currentDate.getMonth(), 15); // 15th of the month
      obligations.push({
        id: 'legal-comite',
        title: t('calendar.legal_obligations.comite_paritario_title'),
        date: meetingDate.toISOString(),
        time: '09:00',
        type: 'Reunión',
        description: t('calendar.legal_obligations.comite_paritario_description'),
        location: t('calendar.legal_obligations.location_meeting_room'),
        projectId: selectedProject?.id || '',
        endDate: new Date(meetingDate.getTime() + 2 * 60 * 60 * 1000).toISOString(), // 2 hours
        progress: 0
      });
    }
    if (totalWorkers >= 100) {
      // Add monthly Prevencionista report
      const reportDate = new Date(currentDate.getFullYear(), currentDate.getMonth() + 1, 0); // Last day of month
      obligations.push({
        id: 'legal-depto',
        title: t('calendar.legal_obligations.depto_prevencion_title'),
        date: reportDate.toISOString(),
        time: '15:00',
        type: 'Auditoría',
        description: t('calendar.legal_obligations.depto_prevencion_description'),
        location: t('calendar.legal_obligations.location_management'),
        projectId: selectedProject?.id || '',
        endDate: new Date(reportDate.getTime() + 4 * 60 * 60 * 1000).toISOString(),
        progress: 0
      });
    }
    return obligations;

  }, [totalWorkers, currentDate, selectedProject, t]);

  const allEvents = [...(events || []), ...legalObligations];

  const getEventsForDay = (day: Date) => {
    return allEvents.filter((event) => isSameDay(parseCalendarDate(event.date), day));
  };

  // ── Round 17 (R4): honest empty duration ─────────────────────────
  // Events without an `endDate` were previously inflated to a 3-day
  // span AND given a random progress 0-99 % so the Gantt always
  // looked busy. Prevencionistas can't trust a chart that fabricates
  // work spans. We now flag those events explicitly and render them
  // as a single-day bar with a "duración no especificada" label.
  // Progress defaults to 0 instead of Math.random().
  const ganttEvents = allEvents.map(e => {
    const hasEnd = !!e.endDate;
    return {
      ...e,
      endDate: hasEnd ? e.endDate : e.date,
      durationUnspecified: !hasEnd,
      progress: typeof e.progress === 'number' ? e.progress : 0,
    };
  });

  const forecast = getForecast();

  // ── Climate Plan Adjustment (real data from Calendar events + weather) ──
  // Convert ONLY today's Calendar Event[] → ScheduledTask[] for the daily
  // climate-aware engine (events from other days/months must not be evaluated
  // against today's live weather).
  const taskCategoryMap: Record<Event['type'], ScheduledTask['category']> = {
    'Inspección': 'excavacion',
    'Capacitación': 'oficina',
    'Auditoría': 'oficina',
    'Reunión': 'oficina',
  };
  const scheduledTasks: ScheduledTask[] = useMemo(() => {
    const today = new Date();
    return (allEvents ?? [])
      .filter((ev) => isSameDay(parseCalendarDate(ev.date), today))
      .map((ev) => ({
        id: ev.id,
        category: taskCategoryMap[ev.type] ?? 'oficina',
        scheduledHour: parseScheduledHour(ev.time),
        outdoor: ev.type === 'Inspección',
        workerUids: [],
      }));
  }, [allEvents]);

  const climateWeather: WeatherConditions | null = useMemo(() => {
    if (!weatherData) return null;
    // WMO_CONDITION_ES returns capitalized labels ('Lluvia ligera', 'Llovizna
    // intensa', 'Tormenta eléctrica', 'Chubascos'), so normalize to lowercase
    // before matching precipitation keywords.
    const cond = (weatherData.condition ?? '').toLowerCase();
    return {
      temperatureC: weatherData.temp,
      humidityPercent: weatherData.humidity,
      windSpeedMs: (weatherData.windSpeed ?? 0) / 3.6,
      rainProbability:
        cond.includes('lluvia') ||
        cond.includes('llovizna') ||
        cond.includes('tormenta') ||
        cond.includes('chubasco')
          ? 0.8
          : 0.1,
      uvIndex: weatherData.uv ?? 0,
      visibilityKm: 10,
    };
  }, [weatherData]);

  const weekdayShort = [
    t('calendar.weekdays_short.mon'),
    t('calendar.weekdays_short.tue'),
    t('calendar.weekdays_short.wed'),
    t('calendar.weekdays_short.thu'),
    t('calendar.weekdays_short.fri'),
    t('calendar.weekdays_short.sat'),
    t('calendar.weekdays_short.sun'),
  ];

  return (
    <div data-testid="calendar-page" className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 sm:space-y-8">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 sm:gap-6">
        <div>
          <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-primary-token uppercase tracking-tighter leading-tight">{t('calendar.page.title')}</h1>
          <p className="text-[9px] sm:text-[10px] font-bold text-zinc-500 uppercase tracking-[0.2em] sm:tracking-[0.3em] mt-2">
            {t('calendar.page.subtitle')}
          </p>
        </div>
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
          {/* View Toggle */}
          <div className="flex bg-zinc-100 dark:bg-zinc-900/50 p-1 rounded-xl border border-zinc-200 dark:border-white/10">
            <button
              onClick={() => setViewMode('calendar')}
              aria-label={t('calendar.view_toggle.calendar')}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-[10px] font-bold uppercase tracking-wider transition-all ${
                viewMode === 'calendar' ? 'bg-surface text-primary-token shadow-sm' : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              <LayoutGrid className="w-4 h-4" />
              <span>{t('calendar.view_toggle.calendar')}</span>
            </button>
            <button
              onClick={() => setViewMode('gantt')}
              aria-label={t('calendar.view_toggle.gantt')}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-[10px] font-bold uppercase tracking-wider transition-all ${
                viewMode === 'gantt' ? 'bg-surface text-primary-token shadow-sm' : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              <BarChartHorizontal className="w-4 h-4" />
              <span>{t('calendar.view_toggle.gantt')}</span>
            </button>
          </div>

          <div className="flex items-center justify-between bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200 dark:border-white/10 rounded-2xl p-1 w-full sm:w-auto">
            <button onClick={prevMonth} aria-label={t('calendar.month_nav.prev')} className="p-2 hover:bg-zinc-200 dark:hover:bg-white/5 rounded-xl text-muted-token hover:text-zinc-900 dark:hover:text-white transition-all">
              <ChevronLeft className="w-5 h-5" />
            </button>
            <span className="px-2 sm:px-4 text-[10px] sm:text-xs font-black text-primary-token uppercase tracking-widest min-w-[120px] sm:min-w-[140px] text-center">
              {dateFormatters.monthYear(currentDate)}
            </span>
            <button onClick={nextMonth} aria-label={t('calendar.month_nav.next')} className="p-2 hover:bg-zinc-200 dark:hover:bg-white/5 rounded-xl text-muted-token hover:text-zinc-900 dark:hover:text-white transition-all">
              <ChevronRight className="w-5 h-5" />
            </button>
          </div>
          <button
            onClick={() => setIsAdding(true)}
            className="bg-zinc-900 dark:bg-white text-white dark:text-black px-6 py-3 rounded-2xl text-[10px] font-black uppercase tracking-widest hover:bg-zinc-800 dark:hover:bg-zinc-200 transition-all shadow-xl shadow-zinc-900/5 dark:shadow-white/5 flex items-center justify-center gap-2 w-full sm:w-auto"
          >
            <Plus className="w-4 h-4" />
            <span>{t('calendar.actions.schedule')}</span>
          </button>
        </div>
      </div>

      {/* Weather Forecast Widget */}
      <div className="bg-elevated border border-zinc-200 dark:border-white/5 rounded-[2rem] p-4 sm:p-6 shadow-xl">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-[10px] font-black text-zinc-500 uppercase tracking-[0.3em]">{t('calendar.weather.bulletin_title')}</h2>
            {forecastSource && forecastAgeMinutes !== null && selectedProject && (
              <p className="mt-1 text-[9px] font-semibold text-zinc-500" data-testid="calendar-weather-source">
                {t('calendar.weather.source_age', {
                  project: selectedProject.name,
                  minutes: forecastAgeMinutes,
                })}
              </p>
            )}
          </div>
          <span className="text-[10px] font-bold text-[#4db6ac] dark:text-[#d4af37] uppercase tracking-wider bg-[#4db6ac]/10 dark:bg-[#d4af37]/10 px-2 py-1 rounded-lg">
            {t('calendar.weather.zettelkasten_active')}
          </span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {forecast.map((day, i) => {
            const Icon = day.icon;
            return (
              <div key={i} className={`p-4 rounded-2xl border ${day.alert ? 'border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10' : 'border-zinc-200 dark:border-white/5 bg-zinc-50 dark:bg-zinc-800/50'} flex items-center justify-between`}>
                <div>
                  <div className="text-[10px] font-black text-zinc-500 uppercase tracking-widest mb-1">
                    {i === 0 ? t('calendar.weather.today') : i === 1 ? t('calendar.weather.tomorrow') : dateFormatters.weekdayLong(day.date)}
                  </div>
                  <div className="flex items-center gap-2">
                    <Icon className={`w-5 h-5 ${day.alert ? 'text-red-500' : day.color}`} />
                    <span className={`text-lg font-black ${day.alert ? 'text-red-600 dark:text-red-400' : 'text-primary-token'}`}>
                      {day.temp}
                    </span>
                  </div>
                  <div className={`text-xs font-bold mt-1 ${day.alert ? 'text-red-600 dark:text-red-400' : 'text-secondary-token'}`}>
                    {day.condition}
                  </div>
                </div>
                {day.alert && (
                  <div className="text-right">
                    <div className="flex items-center gap-1 text-red-500 justify-end mb-1">
                      <Wind className="w-3 h-3" />
                      <span className="text-[9px] font-bold uppercase tracking-wider">{t('calendar.weather.alert')}</span>
                    </div>
                    <p className="text-[8px] text-red-600/80 dark:text-red-400/80 max-w-[100px] leading-tight">
                      {t('calendar.weather.alert_message')}
                    </p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Climate Plan Adjustment — shows how today's weather affects scheduled tasks */}
      {climateWeather && scheduledTasks.length > 0 && (
        <ClimatePlanAdjustment
          tasks={scheduledTasks}
          weather={climateWeather}
        />
      )}

      {/* Main Content Area */}
      {viewMode === 'calendar' ? (
        <div className="bg-elevated border border-zinc-200 dark:border-white/5 rounded-[2.5rem] p-6 shadow-xl">
          <div className="grid grid-cols-7 gap-4 mb-4">
            {weekdayShort.map(day => (
              <div key={day} className="text-center text-[8px] font-black text-zinc-500 uppercase tracking-widest">
                {day}
              </div>
            ))}
          </div>
          <div className="grid grid-cols-7 gap-2">
            {days.map((day, i) => {
              const dayEvents = getEventsForDay(day);
              return (
                <div
                  key={i}
                  className={`min-h-[120px] p-3 rounded-2xl border transition-all ${
                    isSameDay(day, new Date())
                      ? 'bg-[#4db6ac]/10 dark:bg-[#4db6ac]/10 border-[#4db6ac]/30 dark:border-[#d4af37]/30'
                      : 'bg-zinc-50 dark:bg-zinc-900/50 border-zinc-200 dark:border-white/5 hover:border-zinc-300 dark:hover:border-white/10'
                  }`}
                >
                  <span className={`text-xs font-black ${isSameDay(day, new Date()) ? 'text-[#4db6ac] dark:text-[#d4af37]' : 'text-zinc-500'}`}>
                    {format(day, 'd')}
                  </span>
                  <div className="mt-2 space-y-1">
                    {dayEvents.map(event => (
                      <div
                        key={event.id}
                        onClick={() => setSelectedEvent(event)}
                        className="p-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-white/5 text-[8px] font-bold text-primary-token uppercase tracking-wider truncate cursor-pointer hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors"
                      >
                        {event.title}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        /* Gantt Chart View */
        <div className="bg-elevated border border-zinc-200 dark:border-white/5 rounded-[2.5rem] p-6 shadow-xl overflow-x-auto">
          <div className="min-w-[800px]">
            {/* Gantt Header */}
            <div className="flex border-b border-zinc-200 dark:border-white/10 pb-2 mb-4">
              <div className="w-1/4 font-black text-[10px] text-zinc-500 uppercase tracking-widest">{t('calendar.gantt.activity_milestone')}</div>
              <div className="w-3/4 flex">
                {days.map((day, i) => (
                  <div key={i} className="flex-1 text-center text-[8px] font-bold text-zinc-400 border-l border-zinc-100 dark:border-white/5">
                    {format(day, 'd')}
                  </div>
                ))}
              </div>
            </div>

            {/* Gantt Rows */}
            <div className="space-y-3">
              {ganttEvents.map(event => {
                const startDate = parseCalendarDate(event.date);
                const endDate = parseCalendarDate(event.endDate!);

                // Calculate position and width
                const startOffset = Math.max(0, differenceInDays(startDate, monthStart));
                const duration = differenceInDays(endDate, startDate) + 1;
                const totalDays = days.length;

                const leftPercent = (startOffset / totalDays) * 100;
                const widthPercent = (duration / totalDays) * 100;

                return (
                  <div key={event.id} className="flex items-center group">
                    <div className="w-1/4 pr-4">
                      <div className="text-xs font-bold text-primary-token truncate">{event.title}</div>
                      <div className="text-[9px] text-zinc-500 uppercase tracking-wider">
                        {eventTypeLabel(event.type)}
                        {event.durationUnspecified && (
                          <span className="ml-1 text-amber-500" title={t('calendar.gantt.duration_unspecified_tooltip')}>
                            {t('calendar.gantt.duration_unspecified_inline')}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="w-3/4 relative h-8 bg-zinc-50 dark:bg-zinc-800/50 rounded-lg border border-zinc-100 dark:border-white/5">
                      {/* Grid lines */}
                      <div className="absolute inset-0 flex">
                        {days.map((_, i) => (
                          <div key={i} className="flex-1 border-l border-zinc-100 dark:border-white/5 h-full" />
                        ))}
                      </div>

                      {/* Gantt Bar */}
                      {startOffset < totalDays && (
                        <motion.div
                          initial={{ width: 0 }}
                          animate={{ width: `${Math.min(widthPercent, 100 - leftPercent)}%` }}
                          className={`absolute top-1.5 bottom-1.5 rounded-md overflow-hidden cursor-pointer transition-colors ${
                            event.durationUnspecified
                              ? 'bg-amber-500/20 border border-amber-500/50 hover:bg-amber-500/30'
                              : 'bg-emerald-500/20 border border-emerald-500/50 hover:bg-emerald-500/30'
                          }`}
                          style={{ left: `${leftPercent}%` }}
                          onClick={() => setSelectedEvent(event)}
                          title={event.durationUnspecified ? t('calendar.gantt.duration_unspecified_short') : undefined}
                        >
                          <div
                            className={`h-full ${event.durationUnspecified ? 'bg-amber-500' : 'bg-emerald-500'}`}
                            style={{ width: `${event.progress}%` }}
                          />
                          <span className="absolute inset-0 flex items-center justify-center text-[8px] font-black text-emerald-900 dark:text-emerald-100">
                            {event.durationUnspecified ? '—' : `${event.progress}%`}
                          </span>
                        </motion.div>
                      )}
                    </div>
                  </div>
                );
              })}
              {ganttEvents.length === 0 && (
                <div className="text-center py-8 text-zinc-500 text-sm">
                  {t('calendar.gantt.no_events')}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Upcoming Events (Only show in Calendar view) */}
      {viewMode === 'calendar' && (
        <ExternalEventsPanel
          center={selectedProject?.coordinates ?? null}
          days={14}
        />
      )}

      {viewMode === 'calendar' && (
        <div className="space-y-4">
          <h2 className="text-[10px] font-black text-zinc-500 uppercase tracking-[0.3em]">{t('calendar.upcoming_events.title')}</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {loading ? (
              <div className="col-span-full py-12 flex flex-col items-center gap-3">
                <Loader2 className="w-8 h-8 text-[#4db6ac] dark:text-[#d4af37] animate-spin" />
                <p className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">{t('calendar.upcoming_events.syncing')}</p>
              </div>
            ) : (events || []).slice(0, 3).map(event => (
              <div
                key={event.id}
                onClick={() => setSelectedEvent(event)}
                className="bg-elevated border border-zinc-200 dark:border-white/5 rounded-3xl p-6 space-y-4 group hover:border-[#4db6ac]/30 transition-all cursor-pointer shadow-sm"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[8px] font-black text-[#4db6ac] dark:text-[#d4af37] uppercase tracking-widest bg-[#4db6ac]/10 dark:bg-[#d4af37]/10 px-2 py-1 rounded-md border border-[#4db6ac]/20 dark:border-[#d4af37]/20">
                    {eventTypeLabel(event.type)}
                  </span>
                  <Clock className="w-4 h-4 text-zinc-500" />
                </div>
                <h3 className="text-sm font-black text-primary-token uppercase tracking-tight leading-tight">
                  {event.title}
                </h3>
                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-zinc-500">
                    <CalendarIcon className="w-3 h-3" />
                    <span className="text-[9px] font-bold uppercase tracking-wider">
                      {dateFormatters.eventDate(event.date)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-zinc-500">
                    <MapPin className="w-3 h-3" />
                    <span className="text-[9px] font-bold uppercase tracking-wider">{event.location}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      <AddEventModal isOpen={isAdding} onClose={() => setIsAdding(false)} />
      <EventDetailsModal
        isOpen={!!selectedEvent}
        onClose={() => setSelectedEvent(null)}
        event={selectedEvent}
      />
    </div>
  );
}
