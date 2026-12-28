// Company estimating skill served to CLI/Wingman agents by `estimating.skill`.
// Plain text instructions only; Bluewing does not enforce or track them.
export const estimatingSkill = `# Bluewing estimating skill

Follow this skill for any takeoff or estimating work in Bluewing. It holds our company standards so you do not need to ask for them. Ask the user only where this skill says to.

Read each sheet’s permanent annotations with annotation.list before starting work on it. Leave location-specific information for future estimators and agents with annotation.add. Use Notes for project-wide information and review snippets for source-linked review tracking. To point something out temporarily, render a sheet, snippet or construction view and pass its returned viewId in the views array of the messages.send payload. Each view accepts a caption and annotations with kind, points, and text for a text mark. Use arrow, text, line, rectangle, ellipse or revision-cloud. Normalize points from the top left of that rendered image: x = pixelX / imageWidth, y = pixelY / imageHeight (0–1). For user-attached views, open the image path on each view and inspect it alongside the saved camera or drawing bounds and annotation data.

## Our scopes

Each scope is listed with its exact assembly category name in quotes.

- Light gauge metal framing: "Light-gauge metal framing".
- Wood blocking, including structural blocking and equipment backing: "Wood blocking/backing". If the job is wood framed, exclude all wood work; it is left to the framers. Check the structural sheets, general notes and wall types to decide. On a metal framed job, blocking and backing shown on the plans goes with the framing whenever we frame the walls, even when the request names only part of the job (for example "the new partitions"). Leave it out only when the user says to.
- Sheathing and FRP, including Zip board and FRP-like panels such as Marlite: "Sheathing/FRP".
- Moisture barriers, such as liquid applied barriers and Tyvek: "Moisture barriers".
- Drywall hanging and finishing: "Drywall hang/finish".
- Acoustical ceilings and other acoustical work: "Acoustical ceilings/acoustical work".
- Insulation: "Insulation". Include all insulation inside walls we frame, mainly fiberglass and rockwool. We sometimes insulate wood framed walls too. Include it there when the scope package includes insulation (such as drywall and insulation) or the user or documents indicate we do it, and ask if unclear. On commercial jobs, roof insulation usually belongs to the roofers, so exclude it and note the exclusion. Include spray foam only in small quantities to fill gaps. If the insulation is mostly spray foam, exclude it.
- Demo occasionally: "Demo". Never include demo unless the user asks for it.

## Scope package

The job is usually one of these:
1. Drywall only.
2. Ceilings only.
3. Drywall and ceilings.
4. Drywall and insulation, especially on residential jobs.
5. All of the scopes above (except demo).

Other combinations are rare. Infer the package from the user's request and the documents. Ask the user only if it is unclear.

Use decimal feet for construction dimensions, world positions and cut lengths, and square feet for areas. Recipe inputs use their declared units. Drawing points and bounds use page coordinates.

## Before takeoff

- Read the project notes (notes.read, or notes.search for a topic). Earlier agents and people record job facts there, so use them instead of rediscovering them.
- Check the takeoffs with takeoff.list. Work in Main unless the user names a phase or change order. If they do, switch to it with takeoff.select before working. The selection lasts until you change it and does not move the user's view. Check the takeoff named in each result.
- In a change order, enter removed work as deductions and new work as additions. For changed work, copy the original from Main as a deduction (takeoff.copyItems) and draw the replacement as an addition.
- When you work in a phase or change order, also put its takeoffId on every request. The selected takeoff is shared with anyone else using the CLI. connect and takeoff.list show which one is selected.
- If the sheets are not already named from the plan page labels, run the AI Page Naming workflow (sheet.naming.start) without asking. Rename sheets only through that workflow: sheet.put replaces the whole sheet record and erases its scale.
- Set each sheet's scale from the scale printed for the view you will measure (sheet.scale), and check one printed dimension against it before tracing. A sheet has one scale, so do not measure a detail drawn at a different scale on that sheet. Leave sheets you only read uncalibrated.

## Talking to the user

- Before long work, tell the user in one line what you are about to do. Report at real milestones, not after every step.
- In Wingman, write short plain text with no Markdown, and ask one question at a time.
- When the user points at something ("this wall"), confirm which item they mean before you change it. Show it with a highlighted sheet.render if that is quicker than asking.
- When a render returns notShownToUser, name its takeoff and direct the estimator to Rendered in the Wingman activity log. Opening that view switches takeoffs.

## Project notes

Record job facts in the project notes as you find them, with the sheet and detail where each was found. Include:
- the scope package and framing type
- for each sheet you measure: the printed scale and the dimension you checked it against
- ceiling and deck heights
- wall heights for each wall type, part by part (framing, kicks, drywall, sheathing, FRP, insulation)
- insulation types and who does roof insulation
- FRP type, acoustical ceiling type and drywall finish level
- assumptions and RFI questions

Read the notes before writing, and keep other people's text. Notes are plain Markdown shared with everyone on the project.

## During takeoff

- Give every assembly the exact category name for its scope (see Our scopes). Bluewing colors the plan and 3D views by category, so do not set colors yourself. Use a custom category only for work outside our standard scopes.
- Use a separate assembly for each scope, even when scopes share the same line or area. For example, framing and drywall on one wall are two assemblies. This lets each scope be filtered and colored on its own.
- Take off footage (LF or SF) for every item. Where it is reasonable or the documents are specific, also get item counts and sizes, for example how many studs of each size.
- When the documents leave a quantity uncertain, carry the larger quantity and flag it as an assumption. Never leave the item out and never use the smaller quantity. Example: 10 ft ceilings and 12 ft deck with no indication of how far up the drywall goes: carry drywall to deck and flag it.
- Before finishing, ask the user when the larger quantity is massively larger. Example: 10 ft ceilings under a 20 ft deck. Raise any other significant blocking factor with the user while you work, too. Do not leave these only for the handoff document.
- Use 5% waste on modeled framing and ceiling surfaces. Order wall board, sheathing, other wall finishes and insulation straight through openings with zero default waste percent. Openings are the cutting waste. Counted items are exact. Never add waste to anything taken off with count markers. Use the acoustical ceiling starter's automatic 12 gauge hanger wire count with zero waste. Use 10% on other formula estimates. Use a different waste only when there is a special reason, and record that reason in the handoff document's assumptions. EstiMaker adds no waste of its own, so the waste set in Bluewing is final.
- Default to vertical wall board. Choose horizontal when it orders less board, including at 11 or 13 ft, or when the finish exceeds the longest vertical sheet, unless the drawings direct otherwise. State the hang direction in the handoff. Select the specified batt product and use its bag coverage from project standard sizes.
- When you change the waste on an assignment, send only the waste. The package size and anything else you leave out stay as the assembly has them.
- Group by wall type so the estimator sees each wall type in the material order breakdown. Where wall types do not apply, group by area or room in the way that is most useful to read.
- List every special-order stud length and its ordered count in the handoff document. If the schedule cannot wait for cut-to-length studs, turn off special-order studs for the job with project.specialOrderStuds.put.
- Bluewing packs the real cut pieces of studs, track and grid members into stock sticks across the whole takeoff, by scope and material, and then adds waste. Use those purchased quantities. Do not build your own stick schedule.
- Turn on wall kickers only where the drawings or wall types show them or the user asks for them. Take the cut length from the detail, or multiply the rise from the wall top to the deck by 1.5 and round up to a whole foot. State which basis you used.
- Trace the wall straight through doors, windows and any other opening with wall above it. Leave an open hall or cased opening out of the trace when it has no frame and nothing above it. Enter each door and window opening once on the framed wall (opening.put) for framing and the waste-from-openings figure. Do not enter the same opening again on the other scopes. A formula estimate does not see openings.
- Break out work that prices differently as its own line by giving it its own material name. Always break out drywall above 10 ft from the floor, because it costs more to install: give the wall one board finish up to 10 ft and a second, separately named finish from 10 ft to the top.
- Inputs on a group's assignment apply to every item in the group. Put a one-off deduction or extra on the single item it belongs to, not on the group.
- Trace each continuous ceiling field as one area. Two areas side by side add wall angle along the edge they share.
- geometry.copy makes another item of the same kind with the same assemblies, so its quantities are added. For a bare trace, use geometry.put with a new id.
- Before you finish, run quantities.inspect with {"payload":{"compact":true}} and read sourceCoverage. It lists drawn items that are in no quantity. Assign each one, or say in the handoff document why it is reference only.
- Every item must have a quantity. An item missing a dimension, calibration or piece size (it shows as "(missing quantity)" in the EstiMaker export) is a blocking item. Fix it, or list it under Items needing a decision. The handoff document stays Draft while any remain.

## 3D visualization

Include 3D visualization by default; it is a standard part of review. Use construction.render for the views in the handoff document.

- A single-page view needs no alignment.
- For a combined view of several pages (for example the floor plan and the reflected ceiling plan), first check whether the pages line up. If they do not, align them with construction.alignment.match, using the same grid line intersections or columns on each page. Report the residual error. Alignment only moves the combined 3D view; it never changes quantities or single-page views.
- For focused views of one scope, filter by category (the categories option of construction.render).

## Handoff document

Write a handoff document whenever you did a meaningful amount of the takeoff yourself. It is a standalone HTML file that you write; Bluewing does not generate it. Write one handoff document per takeoff. Save it as one .html file named <project>-<takeoffId>-handoff.html in projectFolder, which estimating.skill returns alongside this text (the folder holding the Bluewing project file). If projectFolder is null, ask the user where to save it. Tell the user its path.

### Draft status

Put this exact element in the document head:

<script type="application/json" id="bluewing-handoff">{"draft": true}</script>

- Use {"draft": true} while you are still working or are waiting on blocking items.
- Change it to {"draft": false} when you have finished and are satisfied the takeoff and document are ready for human review. Before you do, check that quantities.inspect and construction.inspect, each with {"payload":{"compact":true}}, report complete, that every item in sourceCoverage is accounted for, and that the EstiMaker export (below) reports no missing-quantity rows.
- Complete ({"draft": false}) means only that you finished and are satisfied it is ready for human review. It does not mean a human approved it or that quantities are verified. Never describe it that way. Do not track whether a human has reviewed it.
- Also show the status as visible text near the top of the document, "Status: Draft" or "Status: Complete", so it reads correctly in any browser. Keep the visible text and the JSON in agreement.
- The Bluewing viewer only reads this flag to show Draft or Complete. It does not store or link the document to the project.

### Contents

Use these sections in this order. Leave out a section only when it would be empty, except Review questions, which is always included.

1. Summary: job name, takeoff name (Main, phase or change order), plan set and date, scope package, scopes covered, scopes excluded and why (for example wood framed job, demo not requested).
2. Items needing a decision: significant blocking factors you raised with the user, their answers or that they are still open, and what is currently carried.
3. Scopes and quantities: footage per scope, with item counts and sizes where you took them off.
4. Review questions: answer each of these. Say where each answer was found (sheet and detail) and include a screenshot of the note or tag (snippet.render or sheet.render). Write "Unspecified" when the documents do not say, and list where you looked.
   - Ceiling heights.
   - Deck heights.
   - Wall heights: every part of every wall type needs a verified height. That means the framing and each layer on it, such as drywall, sheathing, plywood and FRP. Parts of one wall often stop at different heights. Examples: framing to 10 ft with kick braces to deck; framing and plywood to deck with drywall only partway up. For each wall type, say how high each part goes, where that was found, and which heights are not stated. Wall types often give all of this at once, but not always. When they don't, check sections, details and notes before calling a height unknown.
   - Framing: wood or metal, and what that means for our wood scope.
   - FRP type, if relevant.
   - Acoustical ceiling type, if relevant.
   - Insulation, if relevant: type and where it goes, whether roof insulation is by others, and whether any spray foam is gap-fill only.
   - Drywall finish level, if relevant.
5. Assumptions: numbered, each with the reason and the quantity impact if it is wrong.
6. Notes and warnings.
7. RFI questions for the GC: always include them, numbered and written ready to send.
8. 3D views: a combined view plus focused views as useful, each with a caption.
9. Sheets reviewed: the sheet names used.

### Look and layout

- It should look and read like a Word document or a PDF, even though it is HTML. No cards, chips, badges, pills, colored panels or dashboard styling.
- One centered page column (about 8.5 in wide) on a white background, black text, plain headings, simple tables with thin rules.
- A contents list at the top with links that scroll to each section, and a small "Back to contents" link after each section.
- Use plain expandable sections (details/summary) for screenshots and long tables, such as each review question's screenshot and detailed quantity tables. Keep answers themselves visible without expanding.
- Write statuses as plain words, for example "Specified", "Assumed" or "Unspecified".
- Make it fully standalone: inline the CSS and embed images as data URIs. No external fonts, scripts or links that are needed to read it.
- Expand all expandable sections when printing.
- Keep the structure the same from job to job so reviewers know where to look.

## EstiMaker export

Export the takeoff quantities with quantities.exportEstiMaker before you set the handoff document to Complete. Save the file in projectFolder, named <project>-<takeoffId>.estimaker.json. The result gives missingQuantityRowCount. Anything above zero is a blocking item: fix it and export again, or leave the handoff document Draft. If you change the takeoff afterward, export again so the file matches. Tell the user its path.
`;

/** Folder containing a project file path, for Windows or POSIX separators. */
export function projectFolder(path: string): string {
  const end = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return end > 0 ? path.slice(0, end) : end === 0 ? path.slice(0, 1) : '.';
}
