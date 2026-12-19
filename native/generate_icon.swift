import AppKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count >= 2 else {
    FileHandle.standardError.write(Data("Usage: generate_icon <out_png>\n".utf8))
    exit(1)
}
let outPath = CommandLine.arguments[1]

let size = 1024
let colorSpace = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(
    data: nil,
    width: size,
    height: size,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
    exit(1)
}

let fullRect = CGRect(x: 0, y: 0, width: size, height: size)
ctx.clear(fullRect)

// macOS app icon outer squircle bounds
let inset: CGFloat = 100
let cardRect = fullRect.insetBy(dx: inset, dy: inset)
let cornerRadius: CGFloat = 186

func roundedPath(_ rect: CGRect, radius: CGFloat) -> CGPath {
    CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
}

// Drop shadow behind squircle
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -18), blur: 36, color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.52))
let cardPath = roundedPath(cardRect, radius: cornerRadius)
ctx.addPath(cardPath)
ctx.setFillColor(CGColor(red: 0.04, green: 0.06, blue: 0.11, alpha: 1))
ctx.fillPath()
ctx.restoreGState()

// Clip to squircle card
ctx.saveGState()
ctx.addPath(cardPath)
ctx.clip()

// Deep Obsidian Glass Gradient
let bgColors = [
    CGColor(red: 0.035, green: 0.047, blue: 0.086, alpha: 1),
    CGColor(red: 0.065, green: 0.095, blue: 0.175, alpha: 1),
    CGColor(red: 0.045, green: 0.065, blue: 0.125, alpha: 1)
] as CFArray
let bgGrad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 0.52, 1.0])!
ctx.drawLinearGradient(
    bgGrad,
    start: CGPoint(x: cardRect.minX, y: cardRect.maxY),
    end: CGPoint(x: cardRect.maxX, y: cardRect.minY),
    options: []
)

// Subtle atmospheric aura glow behind prism
let auraColors = [
    CGColor(red: 0.25, green: 0.78, blue: 0.96, alpha: 0.28),
    CGColor(red: 0.42, green: 0.35, blue: 0.95, alpha: 0.12),
    CGColor(red: 0.05, green: 0.08, blue: 0.15, alpha: 0.0)
] as CFArray
let auraGrad = CGGradient(colorsSpace: colorSpace, colors: auraColors, locations: [0.0, 0.45, 1.0])!
ctx.drawRadialGradient(
    auraGrad,
    startCenter: CGPoint(x: 512, y: 525),
    startRadius: 10,
    endCenter: CGPoint(x: 512, y: 525),
    endRadius: 420,
    options: []
)

// Subtle precision concentric HUD arcs
ctx.saveGState()
ctx.setStrokeColor(CGColor(red: 0.45, green: 0.85, blue: 1.0, alpha: 0.12))
ctx.setLineWidth(2.0)
ctx.addEllipse(in: CGRect(x: 512 - 300, y: 512 - 300, width: 600, height: 600))
ctx.strokePath()
ctx.setStrokeColor(CGColor(red: 0.65, green: 0.55, blue: 1.0, alpha: 0.09))
ctx.setLineWidth(1.5)
ctx.addEllipse(in: CGRect(x: 512 - 225, y: 512 - 225, width: 450, height: 450))
ctx.strokePath()
ctx.restoreGState()

// Left open glass page
let leftPage = CGMutablePath()
leftPage.move(to: CGPoint(x: 506, y: 316))
leftPage.addCurve(to: CGPoint(x: 244, y: 360), control1: CGPoint(x: 425, y: 332), control2: CGPoint(x: 325, y: 342))
leftPage.addLine(to: CGPoint(x: 244, y: 696))
leftPage.addCurve(to: CGPoint(x: 506, y: 648), control1: CGPoint(x: 335, y: 678), control2: CGPoint(x: 430, y: 668))
leftPage.closeSubpath()

ctx.saveGState()
ctx.addPath(leftPage)
ctx.clip()
let leftColors = [
    CGColor(red: 0.88, green: 0.95, blue: 1.0, alpha: 0.22),
    CGColor(red: 0.50, green: 0.78, blue: 0.98, alpha: 0.08)
] as CFArray
let leftGrad = CGGradient(colorsSpace: colorSpace, colors: leftColors, locations: [0.0, 1.0])!
ctx.drawLinearGradient(leftGrad, start: CGPoint(x: 244, y: 696), end: CGPoint(x: 506, y: 316), options: [])
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(leftPage)
ctx.setStrokeColor(CGColor(red: 0.78, green: 0.94, blue: 1.0, alpha: 0.45))
ctx.setLineWidth(3.0)
ctx.strokePath()
ctx.restoreGState()

// Right open glass page
let rightPage = CGMutablePath()
rightPage.move(to: CGPoint(x: 518, y: 316))
rightPage.addCurve(to: CGPoint(x: 780, y: 360), control1: CGPoint(x: 599, y: 332), control2: CGPoint(x: 699, y: 342))
rightPage.addLine(to: CGPoint(x: 780, y: 696))
rightPage.addCurve(to: CGPoint(x: 518, y: 648), control1: CGPoint(x: 689, y: 678), control2: CGPoint(x: 594, y: 668))
rightPage.closeSubpath()

ctx.saveGState()
ctx.addPath(rightPage)
ctx.clip()
let rightColors = [
    CGColor(red: 0.55, green: 0.72, blue: 1.0, alpha: 0.16),
    CGColor(red: 0.65, green: 0.52, blue: 1.0, alpha: 0.08)
] as CFArray
let rightGrad = CGGradient(colorsSpace: colorSpace, colors: rightColors, locations: [0.0, 1.0])!
ctx.drawLinearGradient(rightGrad, start: CGPoint(x: 518, y: 648), end: CGPoint(x: 780, y: 360), options: [])
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(rightPage)
ctx.setStrokeColor(CGColor(red: 0.72, green: 0.86, blue: 1.0, alpha: 0.40))
ctx.setLineWidth(3.0)
ctx.strokePath()
ctx.restoreGState()

// Etched luminous typography lines on left & right glass pages
ctx.saveGState()
ctx.setLineCap(.round)
ctx.setLineWidth(7.0)
for i in 0..<5 {
    let y = 595.0 - Double(i) * 44.0
    let tilt = 12.0
    let alpha = 0.42 - Double(i) * 0.04
    ctx.setStrokeColor(CGColor(red: 0.84, green: 0.96, blue: 1.0, alpha: alpha))
    ctx.move(to: CGPoint(x: 295, y: y + tilt))
    ctx.addLine(to: CGPoint(x: i == 4 ? 415 : 462, y: y))
    ctx.strokePath()

    ctx.setStrokeColor(CGColor(red: 0.78, green: 0.88, blue: 1.0, alpha: alpha * 0.88))
    ctx.move(to: CGPoint(x: 562, y: y))
    ctx.addLine(to: CGPoint(x: i == 4 ? 675 : 728, y: y + tilt))
    ctx.strokePath()
}
ctx.restoreGState()

// Luminous spine optical beam
ctx.saveGState()
let beamColors = [
    CGColor(red: 0.37, green: 0.92, blue: 0.83, alpha: 0.95),
    CGColor(red: 0.38, green: 0.65, blue: 0.98, alpha: 0.95),
    CGColor(red: 0.65, green: 0.55, blue: 0.98, alpha: 0.95)
] as CFArray
let beamGrad = CGGradient(colorsSpace: colorSpace, colors: beamColors, locations: [0.0, 0.5, 1.0])!
let beamRect = CGRect(x: 505, y: 296, width: 14, height: 392)
let beamPath = roundedPath(beamRect, radius: 7)
ctx.setShadow(offset: .zero, blur: 26, color: CGColor(red: 0.39, green: 0.82, blue: 1.0, alpha: 0.75))
ctx.addPath(beamPath)
ctx.clip()
ctx.drawLinearGradient(beamGrad, start: CGPoint(x: 512, y: 688), end: CGPoint(x: 512, y: 296), options: [])
ctx.restoreGState()

// Inner hairline specular rim
ctx.addPath(roundedPath(cardRect.insetBy(dx: 1.5, dy: 1.5), radius: cornerRadius - 1.5))
ctx.setStrokeColor(CGColor(red: 0.85, green: 0.94, blue: 1.0, alpha: 0.22))
ctx.setLineWidth(3.0)
ctx.strokePath()

ctx.restoreGState()

guard let cgImage = ctx.makeImage() else { exit(1) }
let rep = NSBitmapImageRep(cgImage: cgImage)
guard let data = rep.representation(using: .png, properties: [:]) else { exit(1) }
let url = URL(fileURLWithPath: outPath)
try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
try data.write(to: url)
