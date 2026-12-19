import CoreGraphics
import Foundation
import ImageIO
import PDFKit
import UniformTypeIdentifiers

struct OutlineNode: Encodable {
    let title: String
    let page: Int
    let children: [OutlineNode]
}

struct PageInfo: Encodable {
    let width: Double
    let height: Double
}

struct PDFInfoOutput: Encodable {
    let title: String
    let author: String
    let subject: String
    let page_count: Int
    let outline: [OutlineNode]
    let pages: [PageInfo]
}

struct PDFIngestOutput: Encodable {
    let title: String
    let author: String
    let subject: String
    let page_count: Int
    let outline: [OutlineNode]
    let pages: [PageInfo]
    let texts: [String]
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func loadPDF(_ path: String) -> PDFDocument {
    let url = URL(fileURLWithPath: path)
    guard let doc = PDFDocument(url: url) else {
        fail("Failed to open PDF: \(path)")
    }
    return doc
}

func buildOutline(_ root: PDFOutline?, doc: PDFDocument) -> [OutlineNode] {
    guard let root = root else { return [] }
    var nodes: [OutlineNode] = []
    for i in 0..<root.numberOfChildren {
        guard let child = root.child(at: i) else { continue }
        let title = (child.label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var pageNum = 1
        if let dest = child.destination, let page = dest.page {
            let idx = doc.index(for: page)
            if idx != NSNotFound { pageNum = idx + 1 }
        } else if let action = child.action as? PDFActionGoTo, let page = action.destination.page {
            let idx = doc.index(for: page)
            if idx != NSNotFound { pageNum = idx + 1 }
        }
        let children = buildOutline(child, doc: doc)
        if !title.isEmpty || !children.isEmpty {
            nodes.append(
                OutlineNode(
                    title: title.isEmpty ? "Page \(pageNum)" : title,
                    page: pageNum,
                    children: children
                )
            )
        }
    }
    return nodes
}

func effectivePageSize(_ page: PDFPage) -> CGSize {
    let box = page.bounds(for: .cropBox)
    let rot = ((page.rotation % 360) + 360) % 360
    if rot == 90 || rot == 270 {
        return CGSize(width: box.height, height: box.width)
    }
    return box.size
}

func renderPageToImage(_ page: PDFPage, outPath: String, scale: Double, maxDim: Double = 3600.0) {
    let baseSize = effectivePageSize(page)
    guard baseSize.width > 0 && baseSize.height > 0 else {
        fail("Invalid PDF page dimensions")
    }

    var effectiveScale = max(0.25, scale)
    let longest = max(baseSize.width, baseSize.height)
    if Double(longest) * effectiveScale > maxDim {
        effectiveScale = maxDim / Double(longest)
    }

    let w = max(1, Int((Double(baseSize.width) * effectiveScale).rounded()))
    let h = max(1, Int((Double(baseSize.height) * effectiveScale).rounded()))

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        fail("Failed to allocate CGContext")
    }

    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))

    ctx.saveGState()
    ctx.scaleBy(x: CGFloat(effectiveScale), y: CGFloat(effectiveScale))
    let boxTransform = page.transform(for: .cropBox)
    ctx.concatenate(boxTransform)
    page.draw(with: .cropBox, to: ctx)
    ctx.restoreGState()

    guard let cgImage = ctx.makeImage() else {
        fail("Failed to render CGImage")
    }

    let outURL = URL(fileURLWithPath: outPath)
    try? FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    let lowerPath = outPath.lowercased()
    let isJPEG = lowerPath.hasSuffix(".jpg") || lowerPath.hasSuffix(".jpeg")
    let uti = (isJPEG ? UTType.jpeg.identifier : UTType.png.identifier) as CFString
    guard let dest = CGImageDestinationCreateWithURL(outURL as CFURL, uti, 1, nil) else {
        fail("Failed to create image destination")
    }
    if isJPEG {
        let opts: CFDictionary = [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary
        CGImageDestinationAddImage(dest, cgImage, opts)
    } else {
        CGImageDestinationAddImage(dest, cgImage, nil)
    }
    if !CGImageDestinationFinalize(dest) {
        fail("Failed to finalize image write")
    }
}

func extractMetadataAndPages(_ doc: PDFDocument) -> (String, String, String, [PageInfo]) {
    let attrs = doc.documentAttributes ?? [:]
    let title = (attrs[PDFDocumentAttribute.titleAttribute] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let author = (attrs[PDFDocumentAttribute.authorAttribute] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let subject = (attrs[PDFDocumentAttribute.subjectAttribute] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    var pages: [PageInfo] = []
    pages.reserveCapacity(doc.pageCount)
    for i in 0..<doc.pageCount {
        if let p = doc.page(at: i) {
            let sz = effectivePageSize(p)
            pages.append(PageInfo(width: Double(sz.width), height: Double(sz.height)))
        }
    }
    return (title, author, subject, pages)
}

let args = CommandLine.arguments
if args.count < 3 {
    fail("Usage: aether-pdf <info|cover|render|text|page-text|ingest> <pdf_path> [args...]")
}

let cmd = args[1]
let pdfPath = args[2]
let doc = loadPDF(pdfPath)

switch cmd {
case "ingest":
    guard args.count >= 4 else { fail("Usage: aether-pdf ingest <pdf_path> <cover_out_png> [max_width]") }
    let coverOut = args[3]
    let maxW = args.count >= 5 ? (Double(args[4]) ?? 600.0) : 600.0
    if let firstPage = doc.page(at: 0) {
        let sz = effectivePageSize(firstPage)
        let scale = sz.width > 0 ? (maxW / Double(sz.width)) : 1.5
        renderPageToImage(firstPage, outPath: coverOut, scale: scale, maxDim: 1400.0)
    }
    let (title, author, subject, pages) = extractMetadataAndPages(doc)
    var texts: [String] = []
    texts.reserveCapacity(doc.pageCount)
    for i in 0..<doc.pageCount {
        autoreleasepool {
            let t = doc.page(at: i)?.string ?? ""
            texts.append(t)
        }
    }
    let out = PDFIngestOutput(
        title: title,
        author: author,
        subject: subject,
        page_count: doc.pageCount,
        outline: buildOutline(doc.outlineRoot, doc: doc),
        pages: pages,
        texts: texts
    )
    let enc = JSONEncoder()
    guard let json = try? enc.encode(out) else { fail("JSON encode failed") }
    FileHandle.standardOutput.write(json)

case "info":
    let (title, author, subject, pages) = extractMetadataAndPages(doc)
    let out = PDFInfoOutput(
        title: title,
        author: author,
        subject: subject,
        page_count: doc.pageCount,
        outline: buildOutline(doc.outlineRoot, doc: doc),
        pages: pages
    )
    let enc = JSONEncoder()
    guard let json = try? enc.encode(out) else { fail("JSON encode failed") }
    FileHandle.standardOutput.write(json)

case "cover":
    guard args.count >= 4 else { fail("Usage: aether-pdf cover <pdf_path> <out_png> [max_width]") }
    let outPath = args[3]
    let maxW = args.count >= 5 ? (Double(args[4]) ?? 600.0) : 600.0
    guard let page = doc.page(at: 0) else { fail("PDF has no pages") }
    let sz = effectivePageSize(page)
    let scale = sz.width > 0 ? (maxW / Double(sz.width)) : 1.5
    renderPageToImage(page, outPath: outPath, scale: scale, maxDim: 1400.0)

case "render":
    guard args.count >= 5 else { fail("Usage: aether-pdf render <pdf_path> <page_1based> <out_png> [scale]") }
    let pageNum = Int(args[3]) ?? 1
    let outPath = args[4]
    let scale = args.count >= 6 ? (Double(args[5]) ?? 2.0) : 2.0
    let idx = max(0, min(doc.pageCount - 1, pageNum - 1))
    guard let page = doc.page(at: idx) else { fail("Page out of range") }
    renderPageToImage(page, outPath: outPath, scale: scale, maxDim: 3600.0)

case "text":
    var texts: [String] = []
    texts.reserveCapacity(doc.pageCount)
    for i in 0..<doc.pageCount {
        autoreleasepool {
            let t = doc.page(at: i)?.string ?? ""
            texts.append(t)
        }
    }
    guard let json = try? JSONEncoder().encode(texts) else { fail("JSON encode failed") }
    FileHandle.standardOutput.write(json)

case "page-text":
    let pageNum = args.count >= 4 ? (Int(args[3]) ?? 1) : 1
    let idx = max(0, min(doc.pageCount - 1, pageNum - 1))
    let t = doc.page(at: idx)?.string ?? ""
    FileHandle.standardOutput.write(Data(t.utf8))

default:
    fail("Unknown command: \(cmd)")
}
