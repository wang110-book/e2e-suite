// Stream one record per actual Node test, preserving file and nesting.
export default async function* caseReporter(events) {
  for await (const {type, data} of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue
    if (data.skip || data.todo || data.details?.type === 'suite') continue
    yield JSON.stringify({ file:data.file, name:data.name, nesting:data.nesting,
      outcome:type === 'test:pass' ? 'passed' : 'failing' }) + '\n'
  }
}
