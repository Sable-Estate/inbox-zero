import { registerEngineFeed } from "@/utils/engine/feed";
import { calendarFeed } from "@/utils/engine/calendar/calendar-feed";

registerEngineFeed("calendar", calendarFeed);
