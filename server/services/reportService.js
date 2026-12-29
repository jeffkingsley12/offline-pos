const PDFDocument = require('pdfkit');

/**
 * Generate a PDF End-of-Day report
 * @param {Object} data - { tenantName, date, overview, topProducts, workerPerformance }
 * @returns {Promise<Buffer>}
 */
function generateEODReport(data) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ margin: 50, bufferPages: true });
        const buffers = [];

        doc.on('data', buffers.push.bind(buffers));
        doc.on('end', () => resolve(Buffer.concat(buffers)));
        doc.on('error', reject);

        // FIX: Defensively default numeric overview fields to 0.
        //      If no sales occurred today the analytics query returns
        //      null/undefined for aggregated fields.  Calling .toFixed(2) on
        //      null throws a TypeError that rejects the Promise and returns a
        //      500 to the caller even though the report could have been
        //      rendered successfully with zeros.
         const todayRevenue = data.overview?.todayRevenue ?? 0;
         const todayOrders  = data.overview?.todayOrders  ?? 0;
         const todayProfit  = data.overview?.todayProfit  ?? 0;
         const currency      = data.currency || 'UGX';
         
         // --- Header ---
        doc.fillColor('#444444')
           .fontSize(20)
           .text('End-of-Day Sales Report', { align: 'center' })
           .fontSize(12)
           .text(data.tenantName, { align: 'center' })
           .text(new Date(data.date).toLocaleDateString(), { align: 'center' })
           .moveDown();

        // --- Summary Grid ---
        doc.rect(50, doc.y, 500, 80).fill('#f9f9f9').stroke('#eeeeee');
        const summaryY = doc.y + 20;
        
        doc.fillColor('#666666')
           .fontSize(10)
           .text('TOTAL REVENUE', 70, summaryY)
           .text('TOTAL ORDERS', 220, summaryY)
           .text('AVG ORDER VALUE', 370, summaryY);

        const avgOrderValue = todayOrders > 0
            ? (todayRevenue / todayOrders).toFixed(2)
            : '0.00';

        doc.fillColor('#333333')
           .fontSize(18)
            .text(`${currency}${todayRevenue.toFixed(2)}`, 70, summaryY + 15)
            .text(todayOrders.toString(), 220, summaryY + 15)
            .text(`${currency}${avgOrderValue}`, 370, summaryY + 15);

        doc.moveDown(5);

        // --- Top Products Table ---
        doc.fillColor('#444444')
           .fontSize(14)
           .text('Top Selling Products', 50, doc.y)
           .moveDown(0.5);

        // Table Header
        const tableTop = doc.y;
        doc.fontSize(10).fillColor('#666666');
        doc.text('PRODUCT', 50, tableTop);
        doc.text('UNITS SOLD', 300, tableTop, { align: 'right', width: 100 });
        doc.text('REVENUE', 450, tableTop, { align: 'right', width: 100 });
        
        doc.moveTo(50, tableTop + 15).lineTo(550, tableTop + 15).stroke('#dddddd');
        
        // Table Rows
        let rowY = tableTop + 25;
        doc.fillColor('#333333');
        
        if (!data.topProducts || data.topProducts.length === 0) {
            doc.text('No sales recorded today.', 50, rowY, { italic: true });
        } else {
            data.topProducts.forEach((product) => {
                // FIX: Guard against null total_revenue before calling .toFixed().
                //      A product could appear in product_sales with 0 revenue if
                //      it was sold at zero price (e.g. a promotional item), in
                 //      which case the value is 0 (safe), but a NULL would crash.
                const productRevenue = product.total_revenue ?? 0;
                doc.text(product.product_name || 'Unknown', 50, rowY);
                doc.text((product.total_sold ?? 0).toString(), 300, rowY, { align: 'right', width: 100 });
                doc.text(`${currency}${productRevenue.toFixed(2)}`, 450, rowY, { align: 'right', width: 100 });
                rowY += 20;
                
                if (rowY > 700) { // Simple page break check
                    doc.addPage();
                    rowY = 50;
                }
            });
        }

        // --- Worker Performance Table ---
        doc.moveDown(2);
        doc.fillColor('#444444')
           .fontSize(14)
           .text('Staff Performance', 50, doc.y)
           .moveDown(0.5);

        const workerTableTop = doc.y;
        doc.fontSize(10).fillColor('#666666');
        doc.text('STAFF', 50, workerTableTop);
        doc.text('ORDERS', 300, workerTableTop, { align: 'right', width: 100 });
        doc.text('REVENUE', 450, workerTableTop, { align: 'right', width: 100 });
        
        doc.moveTo(50, workerTableTop + 15).lineTo(550, workerTableTop + 15).stroke('#dddddd');
        
        let workerRowY = workerTableTop + 25;
        doc.fillColor('#333333');
        
        if (!data.workerPerformance || data.workerPerformance.length === 0) {
            doc.text('No staff sales recorded today.', 50, workerRowY, { italic: true });
        } else {
            data.workerPerformance.forEach((worker) => {
                const workerRevenue = worker.revenue_generated ?? 0;
                doc.text(worker.email || 'Unknown', 50, workerRowY);
                doc.text((worker.orders_processed ?? 0).toString(), 300, workerRowY, { align: 'right', width: 100 });
                doc.text(`$${workerRevenue.toFixed(2)}`, 450, workerRowY, { align: 'right', width: 100 });
                workerRowY += 20;
                
                if (workerRowY > 700) {
                    doc.addPage();
                    workerRowY = 50;
                }
            });
        }

        // --- Footer ---
        const pageCount = doc.bufferedPageRange().count;
        for (let i = 0; i < pageCount; i++) {
            doc.switchToPage(i);
            doc.fontSize(8)
               .fillColor('#999999')
               .text(`Generated on ${new Date().toLocaleString()} - Page ${i + 1} of ${pageCount}`, 
                     50, 750, { align: 'center' });
        }

        doc.end();
    });
}

module.exports = {
    generateEODReport
};
