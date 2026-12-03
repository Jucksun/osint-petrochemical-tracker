# Hand-labeled company links

`entity_labels.csv`: 210 (company, facility) links from `facility_link`, used by `python -m dow.ai_eval`.

How the sample was drawn: for every company and link tier, the first links by a hash of
company + RegistryID (up to 6 keyword-only, 4 prefix, 3 exact and 3 GHGRP links each), plus 55
more keyword-only links, because that tier holds most of the noise.

Label rules:

- **yes**: the facility is owned or operated by the company family today, through any subsidiary,
  or through a joint venture where the family holds a large share (Chevron Phillips Chemical
  counts for both Chevron and Phillips 66). Old records count when the named company is a current
  subsidiary (for example a cleanup site registered to Shell Oil Co or ExxonMobil Oil Corp).
- **no**: only the name matches (people, unrelated businesses, towns, streets, housing, a water
  authority), a station that only carries the brand, an asset sold to someone else (ExxonMobil's
  Billings refinery, Marathon Oil's old downstream terminals that went to Marathon Petroleum), or
  a tiny minority stake.
- **unsure**: the record does not say enough. Left out of the metrics.

Every "no" and "unsure" has a note saying why. This is a first pass labeled by Claude from the
facility name, place, industry codes and public ownership history; spot-check and edit freely.
Changing a label only changes the report, never the pipeline.
