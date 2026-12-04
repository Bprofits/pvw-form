# PVW Ad Leads to CRM

**Status: not installed, and not needed.**

Since December 3, 2026 the ad landing pages' own plugin (Precision Ad Landing Pages 1.2.1) sends every lead into the CRM itself: it creates or updates the contact, tags it, and opens a deal in the Ad Landing Pages pipeline. Installing this add-on as well would put every lead in twice and run the CRM's lead workflows twice, so it stays out.

It is kept here in case the landing page plugin ever stops syncing. Before installing it then:

1. Turn off the landing page plugin's own CRM sync, or every lead lands twice.
2. Raise `PVW_ALC_MIN_MS` from 1500 to 2500. The landing page plugin treats a form sent in under 2500 ms as a bot and drops it, so at 1500 this add-on would forward leads the site itself never saved.
