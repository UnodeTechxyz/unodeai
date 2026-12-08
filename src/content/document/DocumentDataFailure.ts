import { DocumentFailure } from './DocumentContracts';
export class DocumentDataFailure extends DocumentFailure {
  constructor(readonly bindingIssue: 'selection' | 'source-text-unrepresentable' | 'source-chart-partial' | 'source-chart-unrepresentable', readonly bindingIndex?: number, readonly bindingField?: 'target' | 'data_from') { super('invalid-input'); }
}
