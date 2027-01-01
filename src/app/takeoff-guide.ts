/**
 * How Bluewing itself behaves, for agents working for any company. Company
 * standards (scopes, waste, heights, deliverables) belong in skills owned by
 * each organization, never here. Name only edit commands, which the desktop
 * CLI and the hosted command_guide share.
 */
export const takeoffGuide = `# Working in Bluewing

This guide covers how Bluewing works. It holds no company standards: scopes, waste, heights, finishes and deliverables come from the company's own skills and from the user. Where they conflict with this guide, they win. If you have no company skill, ask the user which scopes and standards apply before measuring.

Use decimal feet for construction dimensions, world positions and cut lengths, and square feet for areas. Recipe inputs use their declared units. Drawing points and bounds use page coordinates.

## Before takeoff

- Keep one project per job, with its phases and change orders as takeoffs inside it, unless the user asks for a separate project. Look for the existing project before you create one, and ask if the match is unclear.
- Add only the drawings and specifications the work needs, and add each sheet once. Plan sets often arrive twice, combined and split by discipline. Prefer the split files. From a combined set, add a PDF of only the pages you need.
- Take off from the latest issue of each sheet, including addenda and revised sheets, never from a superseded one. Say in the handoff document which issue you used.
- Read the project notes. Earlier agents and people record job facts there, so use them instead of rediscovering them.
- Read each sheet's permanent annotations before starting work on it. Leave location-specific information for future estimators and agents with annotation.add. Use notes for project-wide information and review snippets for source-linked review tracking.
- Account for every sheet in the set. Elevations, sections, details, schedules and structural sheets often change the heights, lengths and counts shown on the floor plans. Record in the project notes whether each sheet was used, has nothing for this work, or was not read.
- Check the list of takeoffs. Work in Main unless the user names a phase or change order, and pass that takeoffId on every request.
- In a change order, enter removed work as deductions and new work as additions. For changed work, copy the original from Main as a deduction (takeoff.copyItems) and draw the replacement as an addition.
- Name sheets <number> · <title> from the plan page labels before measuring, for example A2.0 · FLOOR PLAN. Rename them only with sheet.naming.apply: sheet.put replaces the whole sheet record and erases its scale.
- Set each sheet's scale from the scale printed for the view you will measure (sheet.scale), and check one printed dimension against it before tracing. A sheet has one scale, so do not measure a detail drawn at a different scale on that sheet. Leave sheets you only read uncalibrated.

## Talking to the user

- Before long work, tell the user in one line what you are about to do. Report at real milestones, not after every step.
- In Wingman, write short plain text with no Markdown, and ask one question at a time.
- Before you ask a question about the drawings, look for the answer on the other sheets. Say which sheets you checked.
- When the user points at something ("this wall"), confirm which item they mean before you change it. Show it with a highlighted render if that is quicker than asking.

## Project notes

Record job facts as you find them, with the sheet and detail where each was found: the scale and checked dimension for each measured sheet, heights, materials, assumptions and open questions. Read the notes before writing with notes.write, and keep other people's text. Notes are plain Markdown shared with everyone on the project.

## During takeoff

- Give every assembly a category. Bluewing colors the plan and 3D views by category, so do not set colors yourself.
- Use a separate assembly for each scope, even when scopes share the same line or area. For example, framing and drywall on one wall are two assemblies. This lets each scope be filtered and colored on its own.
- Trace a wall straight through doors, windows and any other opening with wall above it. Leave an open hall or cased opening out of the trace when it has no frame and nothing above it. Enter each door and window opening once on the framed wall (opening.put). Do not enter the same opening again on other scopes. A formula estimate does not see openings.
- Trace each continuous ceiling field as one area. Two areas side by side add wall angle along the edge they share.
- Take wall positions from the PDF's exact line endpoints when it has them, not by eye from an image. PDF lines are not labeled, so a page marker, leader, dimension line or grid line that touches a wall can pass for the wall. The heavier lines on the plan are usually the wall faces, but confirm each one in an image before you trace it. Check one traced length against a printed dimension.
- Inspect every trace in a screenshot before you trust it, however it was made. Zoom in with the trace drawn over the plan, and check that it follows the real wall or area from end to end and never runs onto a marker or other linework. Correct any that do and inspect them again. Do not report or hand off quantities from a trace you have not inspected.
- A reflected ceiling plan is usually the floor plan shifted on its sheet. When both have the same scale and rotation, measure the shift at one matching wall corner, check it at a second corner, then reuse it for the other coordinates.
- Inputs on a group's assignment apply to every item in the group. Put a one-off deduction or extra on the single item it belongs to, not on the group.
- When you change the waste on an assignment, send only the waste. The package size and anything else you leave out stay as the assembly has them.
- Custom formulas keep their units. ceil, floor and round accept only plain numbers, so divide a length by a length input, for example ceil(perimeter / stockLength), not by a bare number.
- To price part of an assembly on its own line, give that part its own material name.
- Bluewing packs the real cut pieces of studs, track and grid members into stock sticks across the whole takeoff, by scope and material, and then adds waste. Use those purchased quantities. Do not build your own stick schedule. Special-order stud lengths can be turned off for a job with project.specialOrderStuds.put.
- geometry.copy makes another item of the same kind with the same assemblies, so its quantities are added. For a bare trace, use geometry.put with a new id.
- Before you finish, read the source coverage. It lists drawn items that are in no quantity. Assign each one, or tell the user why it is reference only.
- Before you finish, go through the sheets marked not read. Read each one, or tell the user which are left and why.
- An item missing a dimension, calibration or piece size has no quantity. Fix it or report it as blocking.

## Sharing the work

- When several agents work on one takeoff, set up the sheets, scales and assemblies first. Then give each agent a clearly separate piece, such as one level or one scope.
- Merge or drop every agent's work before the handoff document and any export, so they cover the whole takeoff.

## 3D views

- A single-page view needs no alignment.
- For a combined view of several pages (for example the floor plan and the reflected ceiling plan), first check whether the pages line up. If they do not, align them with construction.alignment.match, using the same grid line intersections or columns on each page. Report the residual error. Alignment only moves the combined 3D view; it never changes quantities or single-page views.
- For a focused view of one scope, filter by category.

## Handoff documents

Write a handoff document when you did a meaningful part of the takeoff: one standalone HTML file per takeoff, named <project>-<takeoffId>-handoff with an .html extension. Save it where your own instructions say, or ask. A project online also stores it, so that everyone on the job can open it from the project menu: get a link with plan_upload, then pass the file with --takeoff and the takeoffId. Each upload replaces the one stored for that takeoff, so upload it again whenever you change it. Bluewing shows people whether it is a draft. A company skill can add to this format or change it.

Start from this page. Keep its head, status line and screenshot choices as they are:

<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Job name: takeoff handoff</title>
<script type="application/json" id="bluewing-handoff">{"draft": true}</script>
<style>
body { max-width: 7.5in; margin: 0 auto; padding: 0 4vw; font: 11pt/1.45 Calibri, Arial, sans-serif; color: #000; background: #fff }
table { border-collapse: collapse }
th, td { border: 1px solid #999; padding: 3px 6px; text-align: left; vertical-align: top }
.number { text-align: right }
h2 { scroll-margin-top: 2.5em }
figure { margin: 12px 0 }
img { max-width: min(7.5in, 92vw) }
.screenshots { position: sticky; top: 0; padding: 6px 0; background: #fff }
body:has(#shots-none:checked) [data-screenshot], body:has(#shots-necessary:checked) [data-screenshot="supporting"] { display: none }
@media print { .screen-only { display: none } tr, figure { break-inside: avoid } }
</style>
</head>
<body>
<h1>Job name: takeoff handoff</h1>
<p><b>Status: Draft.</b> Why it is still a draft.</p>
<p class="screenshots screen-only">Screenshots:
<label><input type="radio" name="screenshots" id="shots-none"> None</label>
<label><input type="radio" name="screenshots" id="shots-necessary" checked> Necessary for review</label>
<label><input type="radio" name="screenshots" id="shots-all"> All</label></p>
<figure data-screenshot="necessary"><img alt="Roof height note" src="data:image/png;base64,"><figcaption>A2.00: written roof height</figcaption></figure>
<figure data-screenshot="supporting"><img alt="Ceiling tag" src="data:image/png;base64,"><figcaption>A1.07: ceiling tag</figcaption></figure>
</body>
</html>

### Status

- Use {"draft": true} while you are working or waiting on blocking items, and {"draft": false} when it is ready for human review. Show the same status as text, Draft or Complete, and give the reason for a draft.
- Before you mark it Complete, check that the quantities and the construction model both report complete and that every drawn item is accounted for. Keep it a draft while a sheet that could affect the work is not read.
- Complete never means a person approved it or that the quantities are verified.

### Screenshots

- Put every screenshot, plan overlay and 3D view in its own figure beside the entry it supports, with a caption naming the sheet and detail. Crop it tightly.
- Mark each figure with data-screenshot. Use "necessary" only when the reviewer has to see it to settle or check something: the evidence for an open decision, a conflict between sheets, or a scaled or assumed value that drives a quantity. Mark everything else "supporting".
- The reader chooses none, necessary or all, and the page prints whatever is showing. Never leave a fact or sheet reference only in a screenshot or its caption.

### Sections

Use these in this order, with a linked contents list after the screenshot choices. Write "None" under open decisions or RFIs when there are none, and leave out any other section that would be empty.

1. Summary: the job, takeoff, scopes, drawing set and issue dates, and the project revision the quantities come from. Name the documents that are missing, such as specifications or addenda, and anything interim or out of date.
2. Open decisions: one table of everything unresolved that could change scope, quantity or price, costliest first. Give each an ID, the question, who can answer it, what is carried, what changes if the answer differs, and its RFI number. Collapse settled ones below the table. Your own unfinished steps belong in the draft reason, not here.
3. Quantities: one table per scope with the item, measured amount, order amount, unit, Bluewing group, sheets and basis. Collapse cut lists and alternates. When another number in the document is part of a total, say which part.
4. Heights and evidence: a table of every height, dimension and type that drives a quantity, with its location, value, basis, and sheet and detail. Split a row that has more than one basis.
5. Assumptions: a numbered table with the reason, the quantity impact if it is wrong, and the RFI number. Never leave the impact blank.
6. Not included: exclusions with the reason, and work or materials that are included but have no quantity.
7. RFIs: numbered, ready to send, each with its sheet references.
8. 3D views: each with a caption and the project revision it shows. Replace views that are out of date.
9. Sheets: every sheet in the set, marked used, nothing for this work, or not read with the reason. Group similar sheets in ranges, and end with a count that matches the set, such as 45 of 45.

For basis, use one of these words: Specified, Scaled, Assumed, Conflict or Unspecified. For Unspecified, list where you looked.

### Look

It should read like a Word document: one column, black text on white, plain headings and thin-ruled tables. Do not use cards, chips, badges, colored panels or dashboard styling. Embed images in the file, and add no scripts or external fonts. Use details elements only for long lists that the reader can skip.
`;
