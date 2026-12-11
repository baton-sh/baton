import { larkArgs, type LarkRunner, type LarkRunOptions } from "../cli-runner.js";

interface CalendarRange {
  calendarId?: string;
  startIso?: string;
  endIso?: string;
}

interface CalendarEventRef {
  eventId: string;
  calendarId?: string;
}

export interface CalendarEvent extends Record<string, unknown> {
  event_id: string;
  summary?: string;
  description?: string;
}

export class LarkCalendarAdapter {
  constructor(private readonly runner: Pick<LarkRunner, "runData">) {}

  async getAgenda(options: CalendarRange = {}): Promise<CalendarEvent[]> {
    const data = await this.runner.runData<CalendarEvent[] | { events?: CalendarEvent[]; items?: CalendarEvent[] }>(
      larkArgs(["calendar", "+agenda"], {
        "--calendar-id": options.calendarId,
        "--start": options.startIso,
        "--end": options.endIso,
      }),
    );
    return Array.isArray(data) ? data : data?.events ?? data?.items ?? [];
  }

  createEvent(options: CalendarRange & {
    summary: string;
    startIso: string;
    endIso: string;
    description?: string;
    attendeeIds?: string[];
    rrule?: string;
  }, run?: LarkRunOptions): Promise<Record<string, unknown>> {
    return this.runner.runData(larkArgs(["calendar", "+create"], {
      "--calendar-id": options.calendarId,
      "--summary": options.summary,
      "--start": options.startIso,
      "--end": options.endIso,
      "--description": options.description ? "-" : options.description,
      "--attendee-ids": options.attendeeIds?.join(",") || undefined,
      "--rrule": options.rrule,
    }), { ...run, stdin: options.description || undefined });
  }

  updateEvent(options: CalendarEventRef & CalendarRange & {
    summary?: string;
    description?: string;
    addAttendeeIds?: string[];
    removeAttendeeIds?: string[];
    applyTo?: "single" | "all" | "this-and-following";
  }, run?: LarkRunOptions): Promise<Record<string, unknown>> {
    return this.runner.runData(larkArgs(["calendar", "+update"], {
      "--calendar-id": options.calendarId,
      "--event-id": options.eventId,
      "--summary": options.summary,
      "--start": options.startIso,
      "--end": options.endIso,
      "--description": options.description ? "-" : options.description,
      "--add-attendee-ids": options.addAttendeeIds?.join(",") || undefined,
      "--remove-attendee-ids": options.removeAttendeeIds?.join(",") || undefined,
      "--apply-to": options.applyTo,
    }), { ...run, stdin: options.description || undefined });
  }

  rsvpEvent(options: CalendarEventRef & { rsvpStatus: "accept" | "decline" | "tentative" },
    run?: LarkRunOptions): Promise<Record<string, unknown>> {
    return this.runner.runData(larkArgs(["calendar", "+rsvp"], {
      "--calendar-id": options.calendarId,
      "--event-id": options.eventId,
      "--rsvp-status": options.rsvpStatus,
    }), run);
  }
}
