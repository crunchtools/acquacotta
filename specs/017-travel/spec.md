# 017: Travel, a real tool for the trip spreadsheet

Status: Draft · Author: Scott McCarty · Date: 2026-12-03 · Issue: #291

## Why
Scott keeps each trip in a spreadsheet (General Information and Itinerary tabs) and the details he needs on the day in the To-do "Travel" list: the hotel room, the airport parking spot, the trip dates. Neither is editable comfortably on a phone, works offline, or can be driven by an agent, and the spreadsheet keeps no record of what changed.

## Behaviour
- A Travel tab lists trips: Upcoming (the default), Past and All. Each card shows the dates, destination, hotel and room, parking and a countdown, which covers what the To-do Travel list held.
- A trip opens in place: its facts (hotel, room, airport, parking, flight, rental car, address, confirmation, purpose, notes), its itinerary grouped by day, the itinerary total, and its history.
- Itinerary rows carry the spreadsheet's columns: Date, Event (Arrive, Depart, Check In, Check Out, Rent Car, Return Car, Activity), Country, City, Map, Reservation, Cost, Description and Notes, plus an optional local time.
- Everything is editable on a phone, from IndexedDB first, so it reads and edits with no connection and syncs when one returns.
- Calendar (.ics) downloads the trips marked for the family calendar: one all-day event per trip with the hotel, room, flight and parking, plus Arrive and Depart rows.
- MCP: list_trips, get_trip_details, travel_summary, create_trip, update_trip, delete_trip, add/update/delete_itinerary_item, travel_history, travel_calendar_ics.

## History
- The server writes it. Every write (web sync or MCP) is diffed against the stored trips and appends one entry per created, changed or deleted trip, with field-level before and after values. A created or deleted trip keeps its full record, so a delete loses nothing.
- A client cannot remove or rewrite it: the sync payload's own history is ignored.
- Entries are hash-chained, so a hand edit to the Drive file shows as a broken chain (travel_history reports `chain_intact`).
- Until a sync lands, the browser shows its own pending entries. Signed out they are the whole history.

## Storage
`plugins/travel/data.json` in the user's Drive: `{"trips": [...], "history": [...]}`. IndexedDB stores `trips` and `travel_history`. Like the other plugins' data, it syncs through Google Drive only, not pCloud.

## Open
- Family calendar: a private subscribe URL (no new OAuth scope) or writing to Google Calendar (adds the calendar.events scope). v1 ships the .ics download only.
- The General Information tab's fields beyond the ones above.
