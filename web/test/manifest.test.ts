import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { formatManifest } from '../src/ManifestPreview';
import { safeManifest, type Resource } from '../src/model';

describe('manifest formats', () => {
  for (const kind of ['Pod', 'Service', 'Widget']) {
    it(`round-trips the projected ${kind} while retaining YAML scalar types`, () => {
      const resource: Resource = {id:'1',apiVersion:'v1',kind,name:'test',namespace:'shop',status:'',labels:{},manifest:{
        apiVersion:'v1',kind,metadata:{name:'test',labels:{enabled:'true',version:'01'},annotations:{'last-applied':'never-print'}},
        spec:{ports:[{port:80,targetPort:'8080'}],containers:[{env:[{name:'SAMPLE',value:'never-print'}]}]},
      }};
      for (const format of ['yaml','json'] as const) {
        const output=formatManifest(resource,format);
        expect(output).not.toContain('never-print');
        expect(format==='yaml'?parse(output):JSON.parse(output)).toEqual(safeManifest(resource));
      }
    });
  }
});
