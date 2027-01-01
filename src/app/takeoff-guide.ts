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

Bluewing can open an HTML handoff document that you write and show whether it is a draft. Put this exact element in the document head:

<script type="application/json" id="bluewing-handoff">{"draft": true}</script>

Use {"draft": true} while you are working or waiting on blocking items, and {"draft": false} when it is ready for human review. That never means a person approved it. Bluewing only reads this flag. It does not store the document or link it to the project.

List every sheet in the set, not only the ones you used. Mark each one used, nothing for this work, or not read with the reason. Group similar sheets in ranges. Keep the document a draft while a sheet that could affect the work is not read.
`;
