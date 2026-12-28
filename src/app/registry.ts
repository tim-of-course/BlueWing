import {
  commandRegistry,
  commandIndex,
  assemblySchema,
  type CommandDefinition,
  type PayloadSchema,
} from '../core/commands';

import { annotationKinds } from '../core/annotations';
import { standardSizesSchema, companySizes } from '../core/standard-sizes';
const string: PayloadSchema = { type: 'string' };
function entry(
  name: string,
  description: string,
  properties: Record<string, PayloadSchema>,
  required: string[],
  mutates: boolean,
  payload: Record<string, unknown>,
): CommandDefinition {
  return {
    name,
    description,
    schema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
    mutates,
    examples: [{ name, payload }],
  };
}
export const applicationCommands = [
  entry(
    'takeoff.select',
    'Select the CLI current takeoff for subsequent requests in this open project session. Starts on Main; independent of UI selection. An envelope takeoffId overrides one request without changing this selection.',
    { id: string },
    ['id'],
    false,
    { id: 'main' },
  ),
  entry(
    'quantities.exportEstiMaker',
    'Save purchased LF/SF/count quantities as bluewing.takeoff v3 order and sub-item JSON for EstiMaker. Missing dimensions produce named zero-quantity rows; producer errors prevent export. No project changes. Includes takeoff identity, contribution direction and signed quantities after positive purchasing. Uses CLI current takeoff unless envelope takeoffId overrides it. CLI requires an explicit path; UI can choose a destination.',
    { path: string },
    [],
    false,
    { path: '/path/estimate.estimaker.json' },
  ),
  entry(
    'sheet.naming.start',
    'Start the AI Page Naming workflow. Prefetch compact bottom-right title-block text for all sheets or sheetIds and return agent instructions. No names change until sheet.naming.apply.',
    { sheetIds: { type: 'array', items: string, minItems: 1, maxItems: 2000 } },
    [],
    false,
    {},
  ),
  entry(
    'sheet.naming.read',
    'Read a compact batch of title-block snippets for the AI Page Naming workflow (default 5, maximum 20). Region filtering precedes the 1500-character per-page limit. Missing/unclear text includes crop bounds for agent visual inspection.',
    {
      sheetIds: { type: 'array', items: string, minItems: 1, maxItems: 2000 },
      offset: { type: 'number', minimum: 0 },
      limit: { type: 'number', minimum: 1 },
    },
    [],
    false,
    { offset: 0, limit: 5 },
  ),
  entry(
    'sheet.naming.cancel',
    'Cancel queued/in-progress text prefetch, preserving completed cached pages. No project changes.',
    {},
    [],
    false,
    {},
  ),
  entry(
    'performance.start',
    'Start a bounded performance recording, including PDF/cache stages and supported browser responsiveness measurements. No project changes.',
    {},
    [],
    false,
    {},
  ),
  entry(
    'performance.status',
    'Inspect whether performance recording is active and how much evidence is retained.',
    {},
    [],
    false,
    {},
  ),
  entry(
    'performance.stop',
    'Stop performance recording and return its report. Works while another command is running.',
    {},
    [],
    false,
    {},
  ),
  entry(
    'performance.export',
    'Export the current or last performance recording as JSON. No plan text or screenshots are included.',
    { path: string },
    [],
    false,
    { path: '/path/bluewing-performance.json' },
  ),
  entry(
    'help',
    'Get a short CLI introduction or the schema and examples for one command.',
    { command: string },
    [],
    false,
    { command: 'messages.send' },
  ),
  entry(
    'estimating.skill',
    'Return the Bluewing takeoff guide (how scales, tracing, openings, waste and handoff documents work) and projectFolder, the open desktop project file’s folder or null. Read it before any takeoff or estimating work.',
    {},
    [],
    false,
    {},
  ),
  entry(
    'connect',
    'Identify the open project and get conversation instructions. Earlier rows are delivered in messageHistory.',
    { mode: { type: 'string', enum: ['wingman', 'chat'] } },
    [],
    false,
    { mode: 'wingman' },
  ),
  entry(
    'messages.send',
    'Send a message. Attach rendered views by viewId from sheet.render, snippet.render or construction.render. Annotation points are normalized 0–1 from the top left of that rendered frame: x = pixelX / imageWidth, y = pixelY / imageHeight.',
    {
      text: string,
      views: {
        type: 'array',
        maxItems: 8,
        items: {
          type: 'object',
          required: ['viewId'],
          additionalProperties: false,
          properties: {
            viewId: string,
            caption: string,
            annotations: {
              type: 'array',
              items: {
                type: 'object',
                required: ['kind', 'points'],
                additionalProperties: false,
                properties: {
                  kind: {
                    type: 'string',
                    enum: annotationKinds.filter((kind) => kind !== 'freehand'),
                  },
                  text: string,
                  points: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['x', 'y'],
                      additionalProperties: false,
                      properties: {
                        x: { type: 'number', minimum: 0 },
                        y: { type: 'number', minimum: 0 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      attachments: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: string,
            name: string,
            dataUrl: string,
            width: { type: 'number', minimum: 1 },
            height: { type: 'number', minimum: 1 },
          },
          required: ['id', 'name', 'dataUrl', 'width', 'height'],
          additionalProperties: false,
        },
      },
    },
    [],
    false,
    { text: 'Please review this detail.' },
  ),
  entry(
    'messages.read',
    'Read top-level messages after the envelope messagesAfter cursor. Optionally wait up to 25000ms for delivery.',
    {
      waitMs: { type: 'number', minimum: 0 },
    },
    [],
    false,
    { waitMs: 25000 },
  ),
  entry(
    'messages.wait',
    'Wait for user messages after the envelope messagesAfter cursor or for Resume CLI. The native CLI renews up to timeoutMs (default 300000). Continue work on resumed. Stop on ended or project_changed.',
    {
      timeoutMs: { type: 'number', minimum: 0 },
      waitToken: string,
    },
    [],
    false,
    { timeoutMs: 300000 },
  ),
  entry(
    'wingman.inspect',
    'Inspect the Wingman visual presentation.',
    {},
    [],
    false,
    {},
  ),
  entry(
    'wingman.flash',
    'Reveal and briefly highlight the Wingman sidebar.',
    {},
    [],
    false,
    {},
  ),
  entry(
    'project.backup',
    'Save a separate recovery copy of the open desktop project. Existing files are never overwritten.',
    { path: string },
    [],
    false,
    {},
  ),
  entry(
    'snippet.render',
    'Export a saved highlighted snippet with sheet identity and coordinate mapping.',
    {
      id: string,
      caption: string,
      path: string,
      maxDimension: { type: 'number', minimum: 64 },
    },
    ['id', 'path'],
    false,
    { id: 'snippet-1', path: '/path/detail.png' },
  ),
  entry(
    'construction.render',
    'Render a filtered 3D PNG and return its camera and page scope. A named view and explicit azimuth/elevation are mutually exclusive.',
    {
      path: string,
      caption: string,
      width: {
        type: 'number',
        minimum: 64,
        description: 'PNG width in pixels, up to 8192.',
      },
      height: {
        type: 'number',
        minimum: 64,
        description: 'PNG height in pixels, up to 8192.',
      },
      sheetIds: {
        type: 'array',
        items: string,
        description:
          'Omit for all sheets. An empty array gives an empty scene.',
      },
      alignment: {
        type: 'string',
        enum: ['saved', 'none'],
        description:
          'Use or ignore saved combined transforms for multi-sheet views.',
      },
      geometryIds: { type: 'array', items: string },
      categories: { type: 'array', items: { type: 'string', nullable: true } },
      levelId: string,
      materialId: string,
      role: string,
      azimuth: {
        type: 'number',
        description:
          'Camera angle in radians from world +X in the XY plane. Omit view.',
      },
      elevation: {
        type: 'number',
        minimum: -Math.PI / 2,
        description:
          'Camera angle above the XY plane in radians, from -π/2 to π/2. Omit view.',
      },
      view: {
        type: 'string',
        enum: ['isometric', 'top', 'front', 'back', 'left', 'right'],
        description: 'Camera preset. Omit azimuth and elevation.',
      },
      zoom: {
        type: 'number',
        minimum: 0.01,
        description: 'Unitless magnification, default 1.',
      },
      target: {
        type: 'object',
        description:
          'Camera focus in world feet (Z up). Defaults to the filtered model centre.',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          z: { type: 'number' },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
      span: {
        type: 'number',
        minimum: Number.MIN_VALUE,
        description: 'World feet across the shorter image axis at zoom 1.',
      },
      displayMode: { type: 'string', enum: ['solid', 'framing', 'xray'] },
    },
    ['path'],
    false,
    {
      path: '/path/framing.png',
      width: 1600,
      height: 1000,
      view: 'isometric',
      displayMode: 'framing',
    },
  ),
  entry(
    'library.sizes.inspect',
    'Read company standard sizes for new jobs.',
    {},
    [],
    false,
    {},
  ),
  entry(
    'library.sizes.put',
    'Replace company standard sizes for new jobs.',
    {
      sizes: standardSizesSchema,
      expectedLibraryRevision: { type: 'number', minimum: 0 },
    },
    ['sizes', 'expectedLibraryRevision'],
    true,
    { sizes: companySizes(), expectedLibraryRevision: 0 },
  ),
  entry(
    'library.inspect',
    'Read this device’s global assembly library, independent of the project.',
    {},
    [],
    false,
    {},
  ),
  entry(
    'library.put',
    'Replace a global assembly, clearing omitted optional fields. Project copies are independent. Global edits have no project undo.',
    {
      assembly: assemblySchema,
      expectedLibraryRevision: { type: 'number', minimum: 0 },
    },
    ['assembly', 'expectedLibraryRevision'],
    true,
    {
      assembly: commandRegistry.find((entry) => entry.name === 'assembly.put')
        ?.examples[0]?.payload,
      expectedLibraryRevision: 0,
    },
  ),
  entry(
    'library.delete',
    'Delete a global assembly without changing project copies.',
    { id: string, expectedLibraryRevision: { type: 'number', minimum: 0 } },
    ['id', 'expectedLibraryRevision'],
    true,
    { id: 'assembly-1', expectedLibraryRevision: 0 },
  ),
  entry(
    'library.addStarters',
    'Add missing starter assemblies, including previously deleted starters. Preserve existing definitions and project copies.',
    { expectedLibraryRevision: { type: 'number', minimum: 0 } },
    ['expectedLibraryRevision'],
    true,
    { expectedLibraryRevision: 0 },
  ),
  entry(
    'assembly.import',
    'Copy a global assembly into this project with a new id and one undo step.',
    { libraryId: string, id: string },
    ['libraryId', 'id'],
    true,
    { libraryId: 'drywall-face', id: 'project-drywall' },
  ),
  entry(
    'project.create',
    'Create a new local project at a new path. Close the current project first.',
    { name: string, path: string },
    ['name', 'path'],
    true,
    { name: 'Estimate', path: '/path/estimate.bluewing' },
  ),
  entry(
    'project.open',
    'Open a local project. Close the current project first.',
    { path: string },
    ['path'],
    true,
    { path: '/path/estimate.bluewing' },
  ),
  entry(
    'project.close',
    'Close the project and clear session undo history.',
    {},
    [],
    true,
    {},
  ),
  entry(
    'project.import',
    'Import every page of a PDF in one undoable save.',
    { path: string },
    ['path'],
    true,
    { path: '/path/plans.pdf' },
  ),
  entry(
    'sheet.render',
    'Render a sheet region as a PNG with the workspace’s current annotation visibility. Use this result’s pixelToPage matrix to convert its image pixels to page points.',
    {
      sheetId: string,
      caption: string,
      path: string,
      categories: { type: 'array', items: { type: 'string', nullable: true } },
      maxDimension: {
        type: 'number',
        minimum: 64,
        description:
          'Longest PNG side in pixels, default 2048, capped at 4096.',
      },
      mode: {
        type: 'string',
        enum: ['plan', 'takeoff', 'combined'],
        description: 'PDF, takeoff overlay or both (default).',
      },
      highlightIds: {
        type: 'array',
        items: string,
        description: 'Geometry IDs to emphasize on this sheet.',
      },
      bounds: {
        type: 'object',
        description:
          'Crop in rotated page points. x and y locate its top-left corner (x right, y down). Omit for the whole sheet.',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number', minimum: Number.MIN_VALUE },
          height: { type: 'number', minimum: Number.MIN_VALUE },
        },
        required: ['x', 'y', 'width', 'height'],
        additionalProperties: false,
      },
    },
    ['sheetId', 'path'],
    false,
    {
      sheetId: 'sheet-1',
      path: '/path/sheet.png',
      maxDimension: 2048,
      mode: 'combined',
    },
  ),
  entry(
    'web.inspect',
    'Read desktop bridge and cached web version information.',
    {},
    [],
    false,
    {},
  ),
  entry(
    'web.stage',
    'Download and verify a complete web release without activating it.',
    { manifestUrl: string },
    ['manifestUrl'],
    false,
    { manifestUrl: 'https://your-release-host/manifest.json' },
  ),
  entry(
    'web.activate',
    'Activate a staged web release while no project is open.',
    { version: string },
    ['version'],
    true,
    { version: '0.1.1' },
  ),
] as const;

/** UI and terminal discovery share the core registry and these native-session entries. */
export const registry = [...commandRegistry, ...applicationCommands];
export const cliCommandIndex = commandIndex(registry);
