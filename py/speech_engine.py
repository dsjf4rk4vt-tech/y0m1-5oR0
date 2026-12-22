"""
問題読み上げのための計算・実際の発話処理。

このファイルはTkinter(画面表示)のウィジェットには一切触れない。
「テキストを組み立てる」「速度を逆算する」「実際にOSへ発話を依頼する」という
計算・外部呼び出しだけを行う。ボタンの有効/無効やステータスバーの更新といった
画面側の処理はmain.py側で行う。

数値の読み(ひらがな化)と拍数の数え方は number_reading.py が行う。
"""

import math
import sys
import subprocess
import re
import time

import number_reading

#macOSかどうか(読み上げ方式の切り替えに使う)
IS_MACOS=(sys.platform=="darwin")

try:
    import pyttsx3
except ImportError:
    pyttsx3=None


#==============================
# 読み上げ文言の組み立て
#==============================

#各項の後ろに付ける言葉。「では」を仮名にすると「でha」と読まれることがあるため、
#定型句は漢字のままにして、数値の部分だけをひらがなにする。
SUFFIX_MIDDLE="円なり"
SUFFIX_LAST="円では"

#数字の読ませ方
STYLE_DIGITS="digits"   #すべてアラビア数字のまま渡す
STYLE_AUTO="auto"       #ふだんは数字のまま、桁数の多い数だけひらがなにする
STYLE_MIXED="mixed"     #ふだんは数字のまま、桁数の多い数は上の位だけひらがなにする
STYLE_KANA="kana"       #すべてひらがなにする

#読み上げエンジンは、桁数の多い数を位取りで読まず「いち、に、さん…」と一桁ずつ読むことがある。
#この桁数以上の数は、エンジンが一桁ずつ読むものとして扱う
#(STYLE_AUTOでは全体を、STYLE_MIXEDでは上の位だけをひらがなにする)。
#境目はエンジンや音声によって違うため、設定で変えられる(reading_check.pyで確かめられる)。
DEFAULT_KANA_FROM_DIGITS=16


class ReadingOptions:
    """数字の読ませ方の設定(読ませ方と、一桁ずつ読まれ始める桁数)をまとめたもの。
    sen_readingは、千の位の1を「千」にして渡し、11000を「いちまんせん」と読ませるか。
    Windowsの声では自然に読めるが、MacのKyokoは「千」のあとに間が入るので、声によって使い分ける。"""

    def __init__(self,style=STYLE_MIXED,kana_from_digits=DEFAULT_KANA_FROM_DIGITS,sen_reading=False):
        self.sen_reading=sen_reading
        self.style=style
        self.kana_from_digits=kana_from_digits

    def uses_kana_for(self,amount):
        """この数をひらがなにして渡すか"""
        if self.style==STYLE_KANA:
            return True
        if self.style in (STYLE_AUTO,STYLE_MIXED):
            return len(str(amount))>=self.kana_from_digits
        return False


def format_amount(amount,options):
    """読み上げる金額の部分を作る。optionsの読ませ方に従って、ひらがなかアラビア数字にする。
    ひらがなにできない大きさの数(読みの単位を超える数)は、数字のまま返す。"""
    if not options.uses_kana_for(amount):
        if not options.sen_reading or len(str(amount))>=options.kana_from_digits:
            return str(amount)   #(エンジンが一桁ずつ読む長さなら、千の読みは関係ない)
        return number_reading.to_digits_with_sen(amount)
    try:
        if options.style==STYLE_MIXED:
            #エンジンが位取りで読める桁数(境目の1つ手前)までは、数字のまま残す
            return number_reading.to_kana_and_digits(amount,options.kana_from_digits-1,options.sen_reading)
        return number_reading.to_kana(amount,before_yen=True,sen_reading=options.sen_reading)
    except ValueError:
        return str(amount)


def count_phrase_morae(phrase,options):
    """フレーズの拍数。数字のまま渡した数のうち、エンジンが一桁ずつ読む桁数のものは、
    一桁ずつ読む前提で数える(位取りで数えると、見積もりが大きく外れるため)。"""
    return number_reading.count_morae(phrase,spelled_from_digits=options.kana_from_digits)


def build_reading_parts(problem,options=None):
    """1問ぶんのterms(区切り線・合計を含む)から、読み上げるフレーズのリストを作る。
    先頭は「ねがいましては」、以降は各項の「◯◯円なり」等のフレーズ。
    区切り線と合計(末尾2要素)は読まない。

    数値は、options(ReadingOptions)の読ませ方に従って、アラビア数字のまま
    またはひらがな(例: ななひゃくにじゅうよんまん円なり)にして渡す。

    符号(足し算/引き算)が切り替わった項の先頭にだけ、
    「ひいては」(引き算に切り替わったとき)・「加えて」(足し算に戻ったとき)を付ける。
    同じ符号が連続する間は付けない(例: 引き算が2口続く場合、1口目だけ「ひいては」)。
    """
    if options is None:
        options=ReadingOptions()
    numbers=[t for t in problem if isinstance(t,int)][:-1]

    #Macの声は「願いましては」を「がんいましては」と読むことがあるので、ひらがなで渡す
    parts=["ねがいましては"]
    #「願いましては」の直後は、暗黙的に足し算から始まる扱いにする
    #(先頭がいきなり引き算の場合は、1口目に「ひいては」が付く)
    prev_sign="positive"

    for i,n in enumerate(numbers):
        is_last=(i==len(numbers)-1)
        current_sign="negative" if n<0 else "positive"

        prefix=""
        if current_sign!=prev_sign:
            prefix="ひいては" if current_sign=="negative" else "加えて"
        prev_sign=current_sign

        amount_text=format_amount(abs(n),options)
        suffix=SUFFIX_LAST if is_last else SUFFIX_MIDDLE
        parts.append(f"{prefix}{amount_text}{suffix}")

    return parts


def build_answer_parts(answer,options=None):
    """答えの読み上げのフレーズ(「ただいまの答え」「◯◯円」)を作る。負の答えは「マイナス◯◯円」。"""
    if options is None:
        options=ReadingOptions()
    sign="マイナス" if answer<0 else ""
    return ["ただいまの答え",f"{sign}{format_amount(abs(answer),options)}円"]


#==============================
# 速度の自動計算・キャリブレーション
#==============================
#「間」は画面側(main.py)のスピンボックスで指定された秒数をそのまま使う。
#発話速度(WPM)は、目標秒数・拍数・これまでの実測から逆算する。
#
#1フレーズの発話時間を、次の一次関数で見積もる。
#    秒数 = 固定分 + 1拍あたりの秒数 × 拍数 × (BASE_RATE ÷ 発話速度)
#    固定分        : sayの起動、前後の無音など、フレーズの長さに関係なく毎回かかる時間。
#                    発話速度を変えても変わらない
#    1拍あたりの秒数: BASE_RATE(WPM)で話したときの値。発話速度に反比例して伸び縮みする
#
#比例だけ(固定分なし)で見積もると、固定分が「1拍あたり」に混ざってしまう。
#同じ桁数条件なら合うが、桁数を変えると短いフレーズほど見積もりが外れる。
#実測(Kyoko、reading_check.py)では、固定分 約0.55〜0.6秒、1拍 約0.126秒(200WPM)で、
#桁数条件を変えた直後の誤差が、比例の7〜12%から一次関数では2〜4%に下がった。
#
#音声や読ませ方によって話す速さが違うため、その組み合わせごとに別々の値を持つ。
#アラビア数字の文字数は発話時間とあまり比例しない
#(7240000は7文字だが「ななひゃくにじゅうよんまん」は12拍)ため、長さは拍数で数える。

BASE_RATE=200

#初期値(実測したことのない音声・読ませ方で使う)
DEFAULT_FIXED_SECONDS=0.58
DEFAULT_SECONDS_PER_MORA=0.126

#古い実測の重みを、1フレーズごとにこの割合へ減らす(直近およそ30フレーズを重く見る)
OBSERVATION_DECAY=0.97

#最近読んだフレーズの長さ(拍数)のばらつきが、平均のこの割合より小さいときは、
#固定分と1拍あたりを切り分けられないとみなし、固定分はそのままで1拍あたりだけを合わせる
MIN_RELATIVE_SPREAD=0.15

#値として認める範囲(これを外れる推定は、測定の乱れとみなして使わない)
FIXED_SECONDS_RANGE=(0.0,2.0)
SECONDS_PER_MORA_RANGE=(0.01,1.0)

#保存形式の版。2以前(比例だけの値)は固定分が混ざった値なので、読み込み時に捨てる
CALIBRATION_FORMAT_VERSION=3

#==== 速さの効き方(速さの表) ====
#Macのsayは、発話速度に正確に反比例して話す時間が縮む(速度2倍で時間は半分)。
#ブラウザの読み上げ(Windowsの音声など)はそうならず、しかも区間によって効き方が違う
#(実測: 倍率1.0→1.3ではほとんど速くならず、1.3→2.0ではほぼ反比例)。
#そこで、音声ごとに「いくつかの速度で同じフレーズを読んだ時間」を測って表にし、
#「BASE_RATEのときを1とした、話す時間の倍率(時間係数)」を表から読み取る。
#表のない音声は、これまでどおり反比例(BASE_RATE÷速度)とみなす。
#    表の形: [(発話速度, 時間係数), ...] 発話速度の小さい順。時間係数は速度が上がるほど小さい
#    表の点と点の間は、対数で直線につなぐ(速度と時間の関係は、対数で見ると直線に近いため)
#    表の外側は、端の区間の傾きをそのまま延ばす(傾きはRATE_SLOPE_RANGEの範囲に収める)

#表の外側へ延ばすときの傾き(log時間÷log速度)の範囲。-1が反比例
RATE_SLOPE_RANGE=(-1.5,-0.2)

#速度の自動計算で選んでよい発話速度の範囲(WPM。ブラウザの倍率では0.4〜3.0)
AUTO_RATE_RANGE=(80,600)

#時間係数として認める範囲(測定の乱れで極端な値になった表は使わない)
TIME_FACTOR_RANGE=(0.1,10.0)


def _inverse_time_factor(rate):
    """表のない音声の時間係数(速度に反比例)"""
    return BASE_RATE/rate


def _curve_time_factor(curve,rate):
    """速さの表curveから、発話速度rateのときの時間係数を読み取る。"""
    log_rate=math.log(rate)
    points=[(math.log(r),math.log(f)) for r,f in curve]

    if log_rate<=points[0][0]:
        (x0,y0),(x1,y1)=points[0],points[1]
        anchor_x,anchor_y=x0,y0
    elif log_rate>=points[-1][0]:
        (x0,y0),(x1,y1)=points[-2],points[-1]
        anchor_x,anchor_y=x1,y1
    else:
        for (x0,y0),(x1,y1) in zip(points,points[1:]):
            if x0<=log_rate<=x1:
                break
        slope=(y1-y0)/(x1-x0)
        return math.exp(y0+slope*(log_rate-x0))

    #表の外側: 端の区間の傾きで延ばす
    slope=(y1-y0)/(x1-x0)
    slope=min(max(slope,RATE_SLOPE_RANGE[0]),RATE_SLOPE_RANGE[1])
    return math.exp(anchor_y+slope*(log_rate-anchor_x))


def build_rate_curve(samples):
    """いくつかの発話速度で同じフレーズを読んだ実測から、速さの表を作る。
    samplesは(発話速度, 話した秒数)のリスト。発話速度は2種類以上必要。
    同じ速度の実測は平均し、BASE_RATEのときの時間で割って時間係数にする。
    測定の乱れで「速くしたのに遅くなった」点があっても使えるよう、
    速度が上がるほど時間係数が小さくなるように整える。作れないときはNoneを返す。"""
    by_rate={}
    for rate,seconds in samples:
        if rate>0 and seconds>0:
            by_rate.setdefault(float(rate),[]).append(float(seconds))
    if len(by_rate)<2:
        return None

    raw=[(rate,sum(values)/len(values)) for rate,values in sorted(by_rate.items())]
    base_seconds=_curve_time_factor(raw,BASE_RATE)   #BASE_RATEでの時間(測っていなければ表から読む)

    curve=[]
    for rate,seconds in raw:
        factor=seconds/base_seconds
        if curve and factor>=curve[-1][1]:
            #前の点(遅い速度)より時間が長いのはおかしいので、わずかに短い値にそろえる
            factor=curve[-1][1]*0.995
        curve.append((rate,factor))

    if not all(TIME_FACTOR_RANGE[0]<=f<=TIME_FACTOR_RANGE[1] for _,f in curve):
        return None
    return curve


class SpeechTimingModel:
    """1つの「音声|読ませ方」について、発話時間の一次関数(固定分と1拍あたりの秒数)を持ち、
    実測を受け取るたびに学び直す。

    学び直しは、最近の実測ほど重くした最小二乗法で行う。そのための集計値
    (重みの合計、xの合計、yの合計、x²の合計、x·yの合計)を持っている。
    xは「BASE_RATEに換算した拍数」、yは「実際にかかった秒数」。
    time_factorは、発話速度からその音声の時間係数を返す関数(「速さの表」の説明を参照)。
    音声ごとのものなので、ここには保存せず、_get_timing_model()が毎回設定する。"""

    def __init__(self,fixed_seconds=DEFAULT_FIXED_SECONDS,
                 seconds_per_mora=DEFAULT_SECONDS_PER_MORA,sums=None):
        self.fixed_seconds=fixed_seconds
        self.seconds_per_mora=seconds_per_mora
        self.sums=list(sums) if sums else [0.0,0.0,0.0,0.0,0.0]
        self.time_factor=_inverse_time_factor

    def _scaled_morae(self,mora_count,rate):
        """拍数を、BASE_RATEで話したときの長さに換算する(速く話すほど短くなる)"""
        return mora_count*self.time_factor(rate)

    def predict_seconds(self,mora_count,rate):
        return self.fixed_seconds+self.seconds_per_mora*self._scaled_morae(mora_count,rate)

    def observe(self,mora_count,rate,actual_seconds):
        """1フレーズぶんの実測を反映する。"""
        if mora_count<=0 or rate<=0:
            return
        predicted=self.predict_seconds(mora_count,rate)
        if not (predicted/3<actual_seconds<predicted*3):
            #極端な値(エンジンの起動待ちなどで大きくずれた場合)は外れ値として無視
            return

        x=self._scaled_morae(mora_count,rate)
        y=actual_seconds
        weight,sum_x,sum_y,sum_xx,sum_xy=(v*OBSERVATION_DECAY for v in self.sums)
        self.sums=[weight+1,sum_x+x,sum_y+y,sum_xx+x*x,sum_xy+x*y]
        self._refit()

    def _refit(self):
        weight,sum_x,sum_y,sum_xx,sum_xy=self.sums
        mean_x=sum_x/weight
        mean_y=sum_y/weight
        variance=max(0.0,sum_xx/weight-mean_x**2)

        #長さのばらつきが十分あれば、固定分と1拍あたりの両方を求める
        if variance**0.5>=mean_x*MIN_RELATIVE_SPREAD:
            slope=(sum_xy/weight-mean_x*mean_y)/variance
            intercept=mean_y-slope*mean_x
            if (SECONDS_PER_MORA_RANGE[0]<slope<SECONDS_PER_MORA_RANGE[1]
                    and FIXED_SECONDS_RANGE[0]<=intercept<=FIXED_SECONDS_RANGE[1]):
                self.fixed_seconds=intercept
                self.seconds_per_mora=slope
                return

        #同じ長さばかりで切り分けられないときは、固定分はそのままで、1拍あたりだけを合わせる
        per_mora=(mean_y-self.fixed_seconds)/mean_x
        if SECONDS_PER_MORA_RANGE[0]<per_mora<SECONDS_PER_MORA_RANGE[1]:
            self.seconds_per_mora=per_mora

    def to_dict(self):
        return {
            "fixed_seconds":self.fixed_seconds,
            "seconds_per_mora":self.seconds_per_mora,
            "sums":list(self.sums),
        }

    @classmethod
    def from_dict(cls,data):
        """保存された値から作り直す。値が壊れていればValueError/TypeErrorを送出する。"""
        fixed_seconds=float(data["fixed_seconds"])
        seconds_per_mora=float(data["seconds_per_mora"])
        sums=[float(v) for v in data.get("sums",[])]
        if len(sums)!=5 or sums[0]<=0:
            sums=None
        if not (FIXED_SECONDS_RANGE[0]<=fixed_seconds<=FIXED_SECONDS_RANGE[1]
                and SECONDS_PER_MORA_RANGE[0]<seconds_per_mora<SECONDS_PER_MORA_RANGE[1]):
            raise ValueError("範囲外の値です")
        return cls(fixed_seconds,seconds_per_mora,sums)


#「音声|読ませ方」のキー -> SpeechTimingModel
_timing_models={}

#音声 -> 速さの表。表のない音声は反比例とみなす
_rate_curves={}

#最後に使った発話速度(WPM)。速度のスピンボックスの表示を、次回起動時に戻すために保存する。
#見積もりはBASE_RATEを基準にしているため、この値を変えても補正値は変わらない。
_reference_rate=200


def calibration_key(voice_id,options):
    """キャリブレーション値を区別するキー(音声と読ませ方の組み合わせ)"""
    voice_part=voice_id if voice_id else "default"
    return f"{voice_part}|{options.style}"


def _voice_part(voice_id):
    return voice_id if voice_id else "default"


def _get_timing_model(voice_id,options):
    key=calibration_key(voice_id,options)
    if key not in _timing_models:
        _timing_models[key]=SpeechTimingModel()
    model=_timing_models[key]
    curve=_rate_curves.get(_voice_part(voice_id))
    if curve:
        model.time_factor=lambda rate:_curve_time_factor(curve,rate)
    else:
        model.time_factor=_inverse_time_factor
    return model


def get_rate_curve(voice_id):
    """その音声の速さの表(なければNone)"""
    return _rate_curves.get(_voice_part(voice_id))


def set_rate_curve(voice_id,curve):
    """音声の速さの表を記録する(Noneなら表を消して反比例に戻す)。
    これまでの実測は古い換算で集計した値なので、その音声の補正値の集計は捨てて学び直す
    (固定分・1拍あたりの値そのものは、学び直しの出発点として残す)。"""
    voice_part=_voice_part(voice_id)
    if curve:
        _rate_curves[voice_part]=[tuple(point) for point in curve]
    else:
        _rate_curves.pop(voice_part,None)
    for key,model in _timing_models.items():
        #キーは「音声|読ませ方」。音声の名前にも|が入ることがあるので、最後の|で分ける
        if key.rsplit("|",1)[0]==voice_part:
            model.sums=[0.0,0.0,0.0,0.0,0.0]


def get_reference_rate():
    return _reference_rate


def set_reference_rate(new_rate):
    """最後に使った発話速度を記録する(次回起動時に、速度のスピンボックスの表示を戻すため)。"""
    global _reference_rate
    if new_rate>0:
        _reference_rate=new_rate


def get_calibration_state():
    """キャリブレーションの内部状態を、保存できる形(辞書)で取り出す。
    アプリ終了時にapp_settings.py経由でJSONへ保存するために使う。"""
    return {
        "version":CALIBRATION_FORMAT_VERSION,
        "reference_rate":_reference_rate,
        "timing_models":{key:model.to_dict() for key,model in _timing_models.items()},
        "rate_curves":{voice:[list(point) for point in curve] for voice,curve in _rate_curves.items()},
    }


def load_calibration_state(state):
    """get_calibration_state()で取り出した状態を復元する。
    起動時にapp_settings.py経由で読み込んだ内容を反映するために使う。
    stateが不正な形でも、ここで吸収してデフォルト値のまま動き続ける。

    旧形式(版2以前)の値は、固定分が混ざった比例の値で使えないため、
    基準の速度(reference_rate)だけを引き継ぐ。補正値は初期値から学び直す。"""
    global _reference_rate
    if not isinstance(state,dict):
        return
    try:
        _reference_rate=int(state.get("reference_rate",_reference_rate))
    except (TypeError,ValueError):
        pass

    if state.get("version")!=CALIBRATION_FORMAT_VERSION:
        return

    #速さの表は後から加えた項目なので、無い保存データでもそのまま読める(全音声が反比例になる)
    saved_curves=state.get("rate_curves")
    if isinstance(saved_curves,dict):
        for voice_part,points in saved_curves.items():
            try:
                curve=[(float(rate),float(factor)) for rate,factor in points]
            except (TypeError,ValueError):
                continue
            rates=[rate for rate,_ in curve]
            factors=[factor for _,factor in curve]
            if (len(curve)>=2 and all(r>0 for r in rates) and rates==sorted(set(rates))
                    and all(TIME_FACTOR_RANGE[0]<=f<=TIME_FACTOR_RANGE[1] for f in factors)
                    and all(a>b for a,b in zip(factors,factors[1:]))):
                _rate_curves[str(voice_part)]=curve

    saved_models=state.get("timing_models")
    if not isinstance(saved_models,dict):
        return
    for key,data in saved_models.items():
        try:
            _timing_models[str(key)]=SpeechTimingModel.from_dict(data)
        except (KeyError,TypeError,ValueError,AttributeError):
            #壊れた値の組み合わせだけを捨て、ほかは復元する
            continue


def compute_auto_rate(body_parts,target_seconds,pause_per_gap,voice_id,options):
    """目標秒数・本文の拍数・これまでのキャリブレーションから、
    ちょうど良さそうな発話速度(WPM)を逆算する。

    目標秒数 = 間の合計 + フレーズ数×固定分 + 1拍あたり×拍数×時間係数(速度)
    を満たす速度を求める。時間係数は、sayでは BASE_RATE÷速度(反比例)、
    速さの表がある音声では表から読む。どちらも速度が上がるほど小さくなるので、
    二分法で探す。"""
    model=_get_timing_model(voice_id,options)
    num_gaps=max(0,len(body_parts)-1)
    total_pause=pause_per_gap*num_gaps
    total_fixed=model.fixed_seconds*len(body_parts)
    #速度で伸び縮みする部分に使える時間。極端に短くなりすぎないよう、最低1秒は確保する
    speaking_budget=max(1.0,target_seconds-total_pause-total_fixed)

    mora_count=sum(count_phrase_morae(p,options) for p in body_parts)
    if mora_count<=0:
        return _reference_rate

    wanted_factor=speaking_budget/(model.seconds_per_mora*mora_count)
    slowest,fastest=AUTO_RATE_RANGE
    if model.time_factor(slowest)<=wanted_factor:
        return slowest
    if model.time_factor(fastest)>=wanted_factor:
        return fastest
    for _ in range(40):
        middle=(slowest*fastest)**0.5
        if model.time_factor(middle)>wanted_factor:
            slowest=middle
        else:
            fastest=middle
    return int(round((slowest*fastest)**0.5))


def update_calibration(phrase,actual_seconds,rate_used,voice_id,options):
    """実際にかかった時間から、その「音声|読ませ方」の見積もりを学び直す。
    rate_usedは、そのフレーズを読んだときの実際の発話速度(WPM)。"""
    model=_get_timing_model(voice_id,options)
    model.observe(count_phrase_morae(phrase,options),rate_used,actual_seconds)


#==============================
# 音声一覧の取得
#==============================

_voices_cache=None


def get_available_voices():
    """利用可能な音声を[(表示名, voice_id), ...]で返す(先頭に「既定の音声」を追加)。
    一度取得した結果はキャッシュする。
    macOSは`say -v ?`から、それ以外はpyttsx3から取得する。"""
    global _voices_cache
    if _voices_cache is not None:
        return _voices_cache

    voices=[("既定の音声",None)]

    if IS_MACOS:
        try:
            result=subprocess.run(
                ["say","-v","?"],capture_output=True,text=True,timeout=5
            )
            for line in result.stdout.splitlines():
                line=line.strip()
                if not line:
                    continue
                #出力例: "Kyoko               ja_JP    # こんにちは、私の名前はKyokoです。"
                #音声名自体に空白を含むことがある(例:"Eddy (English (US))")ため、
                #名前と言語コードの区切りは「2文字以上の連続した空白」で判定する
                fields=re.split(r"\s{2,}",line)
                name=fields[0].strip() if fields else ""
                if name:
                    voices.append((name,name))
        except Exception:
            #音声一覧が取れなくても、「既定の音声」だけで動作は続けられるようにする
            pass
    elif pyttsx3 is not None:
        try:
            probe_engine=pyttsx3.init()
            for v in probe_engine.getProperty("voices"):
                voices.append((v.name,v.id))
            probe_engine.stop()
        except Exception:
            pass

    _voices_cache=voices
    return _voices_cache


def is_available():
    """この環境で読み上げ自体が使えるか(macOSならsayコマンドが常にあるのでTrue、
    それ以外はpyttsx3が入っているかどうかで決まる)"""
    return IS_MACOS or (pyttsx3 is not None)


#==============================
# 実際の発話処理
#==============================

#macOS以外(pyttsx3を使う場合)で、runAndWait()が返った直後にエンジンをGCで
#破棄すると、環境によっては不安定になることがあるため、しばらく保持しておく。
_ENGINE_KEEPALIVE=[]
_ENGINE_KEEPALIVE_MAX=30


def speak_phrase(phrase,voice_id,rate,cancel_event=None):
    """1フレーズぶんだけを読み上げる(呼び出し元スレッドをブロックする)。
    macOSは標準の`say`コマンドを直接呼び出す(Pythonとの橋渡し部分がなく、
    最も安定して動く方法のため)。それ以外はpyttsx3を使う。
    rateは1分あたりの単語数の目安(words per minute)。

    cancel_event(threading.Event)がセットされたら、発話の途中でも
    できるだけ早く切り上げる。
    """
    if IS_MACOS:
        cmd=["say"]
        if voice_id:
            cmd+=["-v",voice_id]
        cmd+=["-r",str(rate)]
        cmd.append(phrase)

        #Popenにすることで、中断要求が来たときにプロセスごと止められるようにする
        process=subprocess.Popen(cmd)
        while process.poll() is None:
            if cancel_event is not None and cancel_event.is_set():
                process.terminate()
                break
            time.sleep(0.02)
    else:
        engine=pyttsx3.init()
        engine.setProperty("rate",rate)
        if voice_id:
            engine.setProperty("voice",voice_id)
        engine.say(phrase)

        #runAndWait()の代わりに自前でループを回すことで、発話の途中でも
        #cancel_eventを見て打ち切れるようにする(pyttsx3の外部ループ制御機能)
        engine.startLoop(False)
        while engine.isBusy():
            engine.iterate()
            if cancel_event is not None and cancel_event.is_set():
                engine.stop()
                break
            time.sleep(0.01)
        engine.endLoop()

        _ENGINE_KEEPALIVE.append(engine)
        while len(_ENGINE_KEEPALIVE)>_ENGINE_KEEPALIVE_MAX:
            _ENGINE_KEEPALIVE.pop(0)


def _interruptible_sleep(seconds,cancel_event):
    """time.sleep()を短い間隔に分割し、その間cancel_eventを見続けることで、
    間(ポーズ)の途中でも中断要求にすぐ反応できるようにする。"""
    step=0.02
    remaining=seconds
    while remaining>0:
        if cancel_event is not None and cancel_event.is_set():
            return
        this_step=min(step,remaining)
        time.sleep(this_step)
        remaining-=this_step


def speak_sequence(parts,rate,pause_per_gap,voice_id,options,cancel_event=None):
    """1問ぶんの読み上げを、最初から最後まで行う(呼び出し元スレッドをブロックする)。
    呼び出し側(main.py)は、これを別スレッドで実行すること。

    間(pause_per_gap)は固定値、速度(rate)は呼び出し側で決定済みのものを使う。
    「願いましては」は間の対象外(発話後すぐ次に進む)。
    optionsは、partsを作ったときの読ませ方(ReadingOptions。拍数の数え方と補正値の区別に使う)。

    cancel_event(threading.Event)がセットされたら、その時点で読み上げを打ち切る。

    戻り値は、実際にかかった秒数(中断された場合はそこまでの経過秒数)。
    秒数は、最初の数字から最後の「円では」までで、「願いましては」は含めない
    (目標秒数もこの範囲を指すため。compute_auto_rate()も「願いましては」を除いて計算している)。
    「願いましては」の途中で中断された場合は0を返す。
    """
    opening=parts[0]           # 「ねがいましては」
    body_parts=parts[1:]       # 各項の「◯◯円なり」等

    speak_phrase(opening,voice_id,rate,cancel_event)
    if cancel_event is not None and cancel_event.is_set():
        return 0.0

    start_time=time.time()

    for i,phrase in enumerate(body_parts):
        if cancel_event is not None and cancel_event.is_set():
            return time.time()-start_time

        phrase_start=time.time()
        speak_phrase(phrase,voice_id,rate,cancel_event)
        #中断で途中まで読んだフレーズは、短すぎる実測になるので補正に使わない
        if cancel_event is None or not cancel_event.is_set():
            update_calibration(phrase,time.time()-phrase_start,rate,voice_id,options)

        if cancel_event is not None and cancel_event.is_set():
            return time.time()-start_time

        #項と項の「間」。最後の項の後には入れない
        if i<len(body_parts)-1:
            _interruptible_sleep(pause_per_gap,cancel_event)

    return time.time()-start_time
