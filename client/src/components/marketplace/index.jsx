/**
 * Marketplace Components Index
 * 
 * B2B Supply Chain Operating System Components
 * 
 * - PickList: Supplier warehouse interface (pack & dispatch)
 * - InboundDeliveries: Retailer receiving interface (verify & receive)
 * - CashFlowWidget: Financial overview (AP/AR summary)
 */

export { default as PickList } from './PickList';
export { default as InboundDeliveries } from './InboundDeliveries';
export { default as CashFlowWidget } from './CashFlowWidget';

// Component usage examples:
//
// Supplier Dashboard:
//   import { PickList, CashFlowWidget } from './components/marketplace';
//   <CashFlowWidget />
//   <PickList />
//
// Retailer Dashboard:
//   import { InboundDeliveries, CashFlowWidget } from './components/marketplace';
//   <CashFlowWidget />
//   <InboundDeliveries />
//
// Combined Dashboard (for businesses that are both):
//   import { PickList, InboundDeliveries, CashFlowWidget } from './components/marketplace';
//   <CashFlowWidget />  // Shows both AP and AR
//   <PickList />        // If acting as supplier
//   <InboundDeliveries /> // If acting as retailer
