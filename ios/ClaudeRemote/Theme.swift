import SwiftUI

enum Theme {
    static let bg = Color(red: 0.094, green: 0.094, blue: 0.098)
    static let card = Color(red: 0.13, green: 0.13, blue: 0.135)
    static let pill = Color(red: 0.19, green: 0.19, blue: 0.195)
    static let stroke = Color.white.opacity(0.10)
    static let secondary = Color.white.opacity(0.55)
    static let accent = Color(red: 0.85, green: 0.47, blue: 0.34)
    static let green = Color(red: 0.30, green: 0.75, blue: 0.35)
}

struct Pill: ViewModifier {
    func body(content: Content) -> some View {
        content.padding(.horizontal, 16).padding(.vertical, 11)
            .background(Theme.pill, in: Capsule())
            .overlay(Capsule().stroke(Theme.stroke))
    }
}
extension View { func pill() -> some View { modifier(Pill()) } }
